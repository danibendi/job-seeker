import { NextResponse, type NextRequest } from "next/server";
import { hasDatabase } from "@/db";
import { PUSH_DEVICE_COOKIE, removeDeviceById } from "@/lib/notifications";
import { SESSION_COOKIE } from "@/lib/session";

export async function POST(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/login", request.url), 303);
  response.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  const device = request.cookies.get(PUSH_DEVICE_COOKIE)?.value;
  if (device && hasDatabase()) {
    // Signing out stops notifications to this browser, even with an expired session:
    // the id is this browser's own unguessable httpOnly cookie. The cookie stays
    // when removal fails, so the next sign-out can try again.
    try {
      await removeDeviceById(device);
      response.cookies.set(PUSH_DEVICE_COOKIE, "", { path: "/", maxAge: 0 });
    } catch {
      console.warn("[notifications] could not remove the device at sign-out");
    }
  }
  return response;
}
