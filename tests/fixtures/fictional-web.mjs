// A fictional public web for a disposable demo, so a search can save jobs without
// any network. Start the app with NODE_OPTIONS="--import <this file>": requests
// for reserved `.example` hosts get a page made from their address, and every
// other host is left alone. Never load it in a real installation.
//
//   https://careers.<company-slug>.example/jobs/<title-slug>[--closed|--thin]
//
// `--closed` says the position has been filled and `--thin` is too short to
// confirm. codex-web-search.py finds its vacancies here.
import dns from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

const isFictional = (host) => typeof host === "string" && host.endsWith(".example");
const words = (slug) => slug.split("-").filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");

function page(host, path) {
  const company = words(host.replace(/^careers\./, "").replace(/\.example$/, ""));
  const slug = decodeURIComponent(path.split("?")[0].split("/").filter(Boolean).pop() ?? "");
  const [name, state] = slug.split("--");
  const title = words(name);
  if (state === "thin") return `<h1>${title}</h1><p>${company}</p>`;
  const body = `<h1>${title}</h1><p>${company} is a fictional employer.</p><h2>About the role</h2><p>${"You would plan work with product, research and engineering teams, and make decisions easy to follow. ".repeat(5)}</p><h2>Responsibilities</h2><p>Lead planning, reviews and reporting.</p><h2>Requirements</h2><p>Experience with several teams, in English.</p>`;
  return state === "closed" ? `${body}<p>This position has been filled.</p>` : `${body}<a href="/apply">Apply for this job</a>`;
}

const lookup = dns.promises.lookup;
dns.promises.lookup = async (host, options) => {
  if (!isFictional(host)) return lookup.call(dns.promises, host, options);
  const address = { address: "93.184.215.14", family: 4 };
  return options?.all ? [address] : address;
};

const request = https.request;
https.request = (options, ...rest) => {
  if (!isFictional(options?.hostname)) return request.call(https, options, ...rest);
  const respond = rest.find((value) => typeof value === "function");
  const call = Object.assign(new EventEmitter(), { setTimeout() { return call; }, destroy() { return call; } });
  call.end = () => {
    const html = Buffer.from(page(options.hostname, options.path));
    const response = Object.assign(Readable.from([html]), { statusCode: 200, headers: { "content-type": "text/html; charset=utf-8", "content-length": String(html.length) } });
    setImmediate(() => respond?.(response));
    return call;
  };
  return call;
};
syncBuiltinESMExports();
