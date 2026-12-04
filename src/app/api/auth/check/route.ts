import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  KB_AUTH_COOKIE,
  expectedToken,
  isAuthEnabled,
  timingSafeEqualHex,
} from "@/lib/auth/kb-auth";
import { getRustCoreClient } from "@/lib/core/server";

export async function GET() {
  if (!isAuthEnabled()) {
    return NextResponse.json({ authenticated: true, authEnabled: false });
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(KB_AUTH_COOKIE)?.value ?? "";

  const core = await getRustCoreClient();
  if (core) {
    try {
      const res = await core.authVerify({ token });
      return NextResponse.json({
        authenticated: res.valid,
        authEnabled: res.enabled,
      });
    } catch {
      // Fall through to legacy Node kb-auth during rollout.
    }
  }

  const authenticated = timingSafeEqualHex(token, await expectedToken());

  return NextResponse.json({ authenticated, authEnabled: true });
}
