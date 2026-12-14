import { NextRequest, NextResponse } from "next/server";
import { spawn, type ChildProcess } from "node:child_process";
import {
  convertEpubToMarkdownNode,
  prefetchEpubNode,
  readEpubEntryNode,
  searchEpubNode,
} from "@/lib/library/server-store";

let activeTtsChild: ChildProcess | null = null;
function stopActiveTts() {
  if (activeTtsChild) {
    try {
      activeTtsChild.kill();
    } catch {
      // ignore
    }
    activeTtsChild = null;
  }
}

type RouteCtx = { params: Promise<{ op: string }> };

export async function GET(req: NextRequest, { params }: RouteCtx) {
  try {
    const { op } = await params;
    const sp = req.nextUrl.searchParams;
    const vpath = sp.get("path") || "";
    if (!vpath) {
      return NextResponse.json({ error: "Missing path" }, { status: 400 });
    }
    if (op === "prefetch") {
      const data = await prefetchEpubNode(vpath);
      return NextResponse.json(data);
    }
    if (op === "entry") {
      const entry = sp.get("entry") || "";
      if (!entry) {
        return NextResponse.json({ error: "Missing entry" }, { status: 400 });
      }
      const bytes = await readEpubEntryNode(vpath, entry);
      return new NextResponse(new Uint8Array(bytes), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    if (op === "search") {
      const q = sp.get("q") || "";
      const matchCase = sp.get("matchCase") === "1" || sp.get("matchCase") === "true";
      const wholeWord = sp.get("wholeWord") === "1" || sp.get("wholeWord") === "true";
      const limit = Number.parseInt(sp.get("limit") || "100", 10) || 100;
      const matches = await searchEpubNode(vpath, q, matchCase, wholeWord, limit);
      return NextResponse.json({ matches });
    }
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "EPUB read error" },
      { status: 400 }
    );
  }
}

export async function POST(req: NextRequest, { params }: RouteCtx) {
  try {
    const { op } = await params;
    if (op === "convert-markdown") {
      const body = (await req.json()) as { path?: string; destPath?: string };
      if (!body.path) {
        return NextResponse.json({ error: "Missing path" }, { status: 400 });
      }
      const result = await convertEpubToMarkdownNode(body.path, body.destPath);
      return NextResponse.json({ ok: true, ...result });
    }
    if (op === "tts-speak") {
      const body = (await req.json()) as { text?: string; rate?: number; voice?: string };
      const clean = String(body.text || "").trim().slice(0, 4000);
      stopActiveTts();
      if (!clean) return NextResponse.json({ ok: true, supported: true });
      if (process.platform === "darwin") {
        const rate = Math.min(2.5, Math.max(0.5, Number(body.rate) || 1.0));
        const wpm = String(Math.round(180 * rate));
        const args = ["-r", wpm];
        if (body.voice && body.voice.trim().length <= 64) {
          args.push("-v", body.voice.trim());
        }
        args.push("--", clean);
        activeTtsChild = spawn("/usr/bin/say", args, { stdio: "ignore" });
        return NextResponse.json({ ok: true, supported: true });
      }
      return NextResponse.json({ ok: false, supported: false });
    }
    if (op === "tts-stop") {
      stopActiveTts();
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "EPUB convert error" },
      { status: 400 }
    );
  }
}
