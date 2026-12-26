"""Every hosted LinkedIn session goes out through a home-type connection in one country.

There is no fall-back to the provider's data-centre connection. The country "zz"
(and "yy" for another one) and the 203.0.113.x addresses are fictional.
"""
import json
import os
import unittest
from unittest.mock import MagicMock, patch

from scripts.compass_worker import browser as browser_module
from scripts.compass_worker.browser import BrowserError, CloudBrowser, ConnectionRefused, LinkedInBrowser
from tests.python.test_browser_lifecycle import MANAGED, provider

KEY = 'synthetic-key-7f3a'
PROFILE = 'profile-9c1d'
ADDRESS = MANAGED['exitIp']
PROXY_PATH = '/api/v4/browsers/session-123/proxy'


def scripted(reports, calls=None):
    """A stand-in for CloudBrowser.request: allocations succeed, connection reports come from ``reports``.

    Each report is a value to return or an exception to raise; the last one repeats.
    """
    reports = list(reports)

    def request(method, path, body=None):
        if calls is not None:
            calls.append((method, path))
        if path.endswith('/proxy'):
            report = reports.pop(0) if len(reports) > 1 else reports[0]
            if isinstance(report, BaseException):
                raise report
            return report
        if method == 'POST' and path == '/profiles':
            return {'id': 'profile-new'}
        if method == 'POST':
            return {'id': 'session-123', 'cdpUrl': 'wss://synthetic.invalid/cdp'}
        if method == 'PATCH':
            return {}
        return {'id': 'session-123', 'status': 'stopped'}
    return request


def started(reports, key=KEY, calls=None):
    cloud = CloudBrowser(key, PROFILE, country='zz')
    cloud.request = scripted(reports, calls)
    cloud.start()
    return cloud


def transport():
    """A Node transport that is never started for real: Popen returns a quiet fake process."""
    process = MagicMock()
    process.poll.return_value = None
    return MagicMock(return_value=process)


REFUSED_REPORTS = {
    'another country': {**MANAGED, 'country': 'yy'},
    'direct mode': {**MANAGED, 'mode': 'direct'},
    'custom mode': {**MANAGED, 'mode': 'custom'},
    'no mode': {'country': 'zz', 'exitIp': ADDRESS},
    'no exit address': {'mode': 'managed', 'country': 'zz'},
    'empty exit address': {**MANAGED, 'exitIp': ''},
    'HTTP error': 500,
    'not found': 404,
    'unreadable body': b'not json',
    'not an object': b'[]',
}


class RefusedConnectionTest(unittest.TestCase):
    def test_a_refused_connection_stops_the_hosted_browser_and_starts_no_transport(self):
        for name, report in REFUSED_REPORTS.items():
            log = []
            popen = transport()
            with self.subTest(report=name), provider('normal', proxy=report, log=log) as events, \
                    patch.object(browser_module.subprocess, 'Popen', popen):
                cloud = CloudBrowser(KEY, PROFILE, country='zz')
                with self.assertRaises(ConnectionRefused) as raised:
                    with LinkedInBrowser(cloud=cloud):
                        self.fail('LinkedIn must not be opened')
                self.assertEqual(events, ['allocated', 'stop_requested'])
                self.assertIn(('GET', PROXY_PATH), log)
                self.assertIsNone(cloud.browser_id)
                self.assertIsNone(cloud.connection)
                popen.assert_not_called()
                self.assertNotIn(ADDRESS, str(raised.exception))

    def test_the_provider_reporting_another_country_refuses_start(self):
        with self.assertRaises(ConnectionRefused):
            started([{**MANAGED, 'country': 'yy'}])


class AddressTest(unittest.TestCase):
    def test_the_address_is_kept_only_as_a_tag(self):
        cloud = started([MANAGED])
        self.assertNotIn(ADDRESS, json.dumps(cloud.connection))
        self.assertRegex(cloud.connection['addressTag'], r'^[0-9a-f]{12}$')
        same = started([MANAGED]).connection['addressTag']
        other_address = started([{**MANAGED, 'exitIp': '203.0.113.8'}]).connection['addressTag']
        other_key = started([MANAGED], key='synthetic-key-other').connection['addressTag']
        self.assertEqual(same, cloud.connection['addressTag'])
        self.assertNotEqual(other_address, cloud.connection['addressTag'])
        self.assertNotEqual(other_key, cloud.connection['addressTag'])

    def test_the_browser_session_records_the_connection_without_its_address(self):
        log = []
        with provider('normal', log=log) as events, patch.object(browser_module.subprocess, 'Popen', transport()), \
                patch.object(LinkedInBrowser, 'command', return_value={'connected': True}):
            browser = LinkedInBrowser(cloud=CloudBrowser(KEY, PROFILE, country='zz'))
            with browser:
                self.assertEqual(browser.connection['mode'], 'managed')
                self.assertEqual(browser.connection['country'], 'zz')
                self.assertIsNone(browser.connection['addressStable'])
                self.assertNotIn(ADDRESS, json.dumps(browser.connection))
        # Leaving the session read the connection again before stopping the browser.
        reads = [index for index, call in enumerate(log) if call == ('GET', PROXY_PATH)]
        self.assertEqual(len(reads), 2)
        self.assertLess(reads[1], log.index(('PATCH', '/api/v4/browsers/session-123')))
        self.assertEqual(events, ['allocated', 'stop_requested'])
        self.assertIs(browser.connection['addressStable'], True)
        self.assertNotIn(ADDRESS, json.dumps(browser.connection))
        self.assertNotIn(ADDRESS, json.dumps(browser.usage))


class RecheckTest(unittest.TestCase):
    def test_the_second_report_says_whether_the_connection_held(self):
        # Three answers are told apart: the same connection; a home-type
        # connection in the same country with another address (which a
        # home-type connection may change by itself); and a report that says
        # outright it is not the connection required. A report that names no
        # type or no country says nothing either way.
        cases = {
            'same connection': (MANAGED, True, True),
            'another exit address': ({**MANAGED, 'exitIp': '203.0.113.9'}, False, True),
            'no exit address': ({'mode': 'managed', 'country': 'zz'}, False, True),
            'another country': ({**MANAGED, 'country': 'yy'}, False, False),
            'another country and address': ({**MANAGED, 'country': 'yy', 'exitIp': '203.0.113.9'}, False, False),
            'another mode': ({**MANAGED, 'mode': 'direct'}, False, False),
            'another mode, no country': ({'mode': 'direct', 'exitIp': ADDRESS}, False, False),
            'another country, no mode': ({'country': 'yy', 'exitIp': ADDRESS}, False, False),
            'no mode': ({'country': 'zz', 'exitIp': ADDRESS}, False, None),
            'no country': ({'mode': 'managed', 'exitIp': ADDRESS}, False, None),
            'a country that cannot be read': ({**MANAGED, 'country': 'zzz'}, False, None),
            'an empty report': ({}, False, None),
        }
        for name, (second, stable, held) in cases.items():
            with self.subTest(second=name):
                cloud = started([MANAGED, second])
                self.assertIsNone(cloud.connection['held'])
                self.assertIs(cloud.recheck_connection()['addressStable'], stable)
                self.assertIs(cloud.connection['addressStable'], stable)
                self.assertIs(cloud.connection['held'], held)
                # The record keeps the connection the session was started on.
                self.assertEqual(cloud.connection['country'], 'zz')
                self.assertEqual(cloud.connection['mode'], 'managed')
                self.assertNotIn('203.0.113', json.dumps(cloud.connection))

    def test_a_failed_second_report_leaves_the_record_as_it_was(self):
        for name, second in {'request failed': BrowserError('Browser Use returned HTTP 503'),
                             'not an object': ['unexpected']}.items():
            with self.subTest(second=name):
                cloud = started([MANAGED, second])
                before = dict(cloud.connection)
                self.assertEqual(cloud.recheck_connection(), before)
                self.assertEqual(cloud.connection, before)
                self.assertIsNone(cloud.connection['addressStable'])
                # Nothing could be read: neither held nor not held.
                self.assertIsNone(cloud.connection['held'])


class ConfiguredBrowserTest(unittest.TestCase):
    HOSTED = {'BROWSER_USE_API_KEY': KEY, 'COMPASS_LINKEDIN_PROFILE_ID': PROFILE}
    LOCAL = {'COMPASS_LINKEDIN_CDP_URL': 'ws://127.0.0.1:9222'}

    def configured(self, environment):
        before = dict(os.environ)
        try:
            with patch.dict(os.environ, environment, clear=True):
                return browser_module.configured_browser()
        finally:
            self.assertEqual(dict(os.environ), before)

    def test_a_local_browser_needs_the_home_connection_acknowledgement(self):
        for value in (None, '', 'office', 'direct'):
            with self.subTest(acknowledgement=value):
                environment = dict(self.LOCAL)
                if value is not None:
                    environment['COMPASS_LINKEDIN_LOCAL_CONNECTION'] = value
                with self.assertRaises(ConnectionRefused):
                    self.configured(environment)
        for value in ('home', ' Home '):
            with self.subTest(acknowledgement=value):
                browser = self.configured({**self.LOCAL, 'COMPASS_LINKEDIN_LOCAL_CONNECTION': value})
                self.assertIsInstance(browser, LinkedInBrowser)
                self.assertIsNone(browser.cloud)

    def test_a_hosted_browser_takes_the_country_with_no_default(self):
        for value, expected in ((None, None), ('ZZ', 'zz'), (' zz ', 'zz'), ('direct', None), ('', None), ('ZZZ', None)):
            with self.subTest(country=value):
                environment = dict(self.HOSTED)
                if value is not None:
                    environment['COMPASS_LINKEDIN_PROXY_COUNTRY'] = value
                self.assertEqual(self.configured(environment).cloud.country, expected)

    def test_creating_a_profile_needs_no_country(self):
        calls = []
        cloud = CloudBrowser(KEY, None)
        cloud.request = scripted([MANAGED], calls)
        self.assertEqual(cloud.create_profile(), 'profile-new')
        self.assertEqual(calls, [('POST', '/profiles')])
        # The same through the configuration the --create-profile command reads.
        calls.clear()
        cloud = self.configured({'BROWSER_USE_API_KEY': KEY}).cloud
        cloud.request = scripted([MANAGED], calls)
        self.assertEqual(cloud.create_profile(), 'profile-new')
        self.assertEqual(calls, [('POST', '/profiles')])


class ConnectionCheckTest(unittest.TestCase):
    """The operator's --check-connection: a hosted browser for a moment, no page, a throwaway profile."""

    def check(self, mode='normal', proxy=MANAGED):
        log = []
        with provider(mode, proxy=proxy, log=log):
            # The stand-in provider's own address, so nothing here reaches a real one.
            environment = {'BROWSER_USE_API_KEY': KEY, 'COMPASS_LINKEDIN_PROXY_COUNTRY': 'zz',
                           'COMPASS_LINKEDIN_PROFILE_ID': PROFILE, 'COMPASS_BROWSER_USE_API_URL': browser_module.API}
            with patch.dict(os.environ, environment, clear=True), \
                    patch.object(browser_module.subprocess, 'Popen', transport()) as popen:
                report = browser_module.check_connection()
        popen.assert_not_called()
        return report, log

    def test_it_reports_a_home_connection_and_removes_its_throwaway_profile(self):
        report, log = self.check()
        self.assertEqual({key: report[key] for key in ('homeConnection', 'countryMatches', 'stopConfirmed', 'profileRemoved')},
                         {'homeConnection': True, 'countryMatches': True, 'stopConfirmed': True, 'profileRemoved': True})
        self.assertIsInstance(report['startSeconds'], float)
        # Its own profile, never the one that holds the sign-in; the provider answers the delete with no body.
        self.assertEqual(log[0], ('POST', '/api/v4/profiles'))
        self.assertEqual(log[-1], ('DELETE', '/api/v4/profiles/session-123'))
        self.assertNotIn(PROFILE, json.dumps(log))
        self.assertNotIn(ADDRESS, json.dumps(report))
        self.assertNotIn('zz', json.dumps(report))

    def test_it_says_so_when_the_connection_is_not_the_one_asked_for(self):
        for name, proxy, expected in (
            ('another country', {**MANAGED, 'country': 'yy'}, {'homeConnection': True, 'countryMatches': False}),
            ('a data-centre connection', {**MANAGED, 'mode': 'direct'}, {'homeConnection': False, 'countryMatches': True}),
            ('no report', 500, {'homeConnection': False, 'countryMatches': False}),
        ):
            with self.subTest(report=name):
                report, log = self.check(proxy=proxy)
                self.assertEqual({key: report[key] for key in expected}, expected)
                self.assertTrue(report['stopConfirmed'])
                self.assertEqual(log[-1][0], 'DELETE')

    def test_a_profile_that_could_not_be_removed_does_not_cost_the_report(self):
        report, _log = self.check(mode='delete_fails')
        self.assertTrue(report['homeConnection'] and report['countryMatches'])
        self.assertFalse(report['profileRemoved'])

    def test_without_a_country_nothing_is_asked_of_the_provider(self):
        log = []
        with provider('normal', log=log):
            environment = {'BROWSER_USE_API_KEY': KEY, 'COMPASS_BROWSER_USE_API_URL': browser_module.API}
            with patch.dict(os.environ, environment, clear=True), self.assertRaises(ConnectionRefused) as refused:
                browser_module.check_connection()
        self.assertTrue(refused.exception.setting)
        self.assertEqual(log, [])


class RefusalMessageTest(unittest.TestCase):
    def test_no_refusal_names_an_address_the_key_or_the_profile(self):
        messages = []
        for country in (None, 'direct', 'ZZZ'):
            cloud = CloudBrowser(KEY, PROFILE, country=country)
            cloud.request = scripted([MANAGED])
            with self.assertRaises(ConnectionRefused) as raised:
                cloud.start()
            messages.append(str(raised.exception))
        for report in list(REFUSED_REPORTS.values()) + [BrowserError(f'Browser Use returned HTTP 500 for {ADDRESS}')]:
            if isinstance(report, (int, bytes)):
                continue  # Sent over real HTTP above; here every report is a value or an error.
            with self.assertRaises(ConnectionRefused) as raised:
                started([report])
            messages.append(str(raised.exception))
        with patch.dict(os.environ, {'COMPASS_LINKEDIN_CDP_URL': 'ws://127.0.0.1:9222', **ConfiguredBrowserTest.HOSTED},
                        clear=True), self.assertRaises(ConnectionRefused) as raised:
            browser_module.configured_browser()
        messages.append(str(raised.exception))
        self.assertEqual(len(messages), 11)
        for message in messages:
            self.assertTrue(message)
            for secret in ('203.0.113', KEY, PROFILE, 'session-123'):
                self.assertNotIn(secret, message)


if __name__ == '__main__':
    unittest.main()
