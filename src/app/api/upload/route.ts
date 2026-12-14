import { NextRequest } from "next/server";
import { POST as uploadWithPathPost, PUT as uploadWithPathPut } from "./[...path]/route";

export async function POST(req: NextRequest) {
  return uploadWithPathPost(req, { params: Promise.resolve({ path: ["."] }) });
}

export async function PUT(req: NextRequest) {
  return uploadWithPathPut(req, { params: Promise.resolve({ path: ["."] }) });
}
