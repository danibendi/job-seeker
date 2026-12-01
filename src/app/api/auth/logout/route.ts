import { NextResponse, type NextRequest } from "next/server";
import { hasDatabase } from "@/db";
import { PUSH_DEVICE_COOKIE, removeDeviceById } from "@/lib/notifications";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";

export async function POST(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/login", request.url), 303);
  response.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  const device = request.cookies.get(PUSH_DEVICE_COOKIE)?.value;
  if (device) {
    // Signing out stops notifications to this browser. Only a signed-in browser may remove one.
    if (hasDatabase() && await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value)) {
      try { await removeDeviceById(device); } catch { console.warn("[notifications] could not remove the device at sign-out"); }
    }
    response.cookies.set(PUSH_DEVICE_COOKIE, "", { path: "/", maxAge: 0 });
  }
  return response;
}
