import { NextResponse } from "next/server";
import { getNationalMemoryReadPilotCodes, readNationalMemoryPilotBatch, readPilotNationalManualRecords } from "@/app/lib/national-memory-pilot";
import type { NationalAddressInput } from "@/app/lib/national-address-memory";
import { MAX_ROUTE_STOPS } from "@/app/lib/spreadsheet-import";

export const runtime = "nodejs";

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const fields = new Set(["city", "uf", "cep", "address", "neighborhood", "complement"]);

function respond(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function validInput(row: unknown): row is NationalAddressInput {
  return !!row && typeof row === "object" && !Array.isArray(row) &&
    Object.entries(row).every(([key, value]) => fields.has(key) &&
      (value == null || (typeof value === "string" && value.length <= 500) ||
        ((key === "cep" || key === "complement") && typeof value === "number" && Number.isFinite(value))));
}

async function readRows(request: Request): Promise<NationalAddressInput[] | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1024 * 1024) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!body || typeof body !== "object" || !("rows" in body)) return null;
  const rows: unknown = body.rows;
  return Array.isArray(rows) && rows.length > 0 && rows.length <= MAX_ROUTE_STOPS && rows.every(validInput) ? rows : null;
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  const allowedCodes = getNationalMemoryReadPilotCodes();
  if (!allowedCodes || !loopbackHosts.has(url.hostname)) return respond({ error: "pilot_disabled" }, 404);
  const origin = request.headers.get("origin");
  if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
    return respond({ error: "forbidden" }, 403);
  }

  try {
    const { getServerSession } = await import("next-auth");
    const { authOptions } = await import("@/app/lib/auth");
    const session = await getServerSession(authOptions);
    const user = session?.user as { id?: string; role?: string } | undefined;
    if (!user?.id) return respond({ error: "unauthorized" }, 401);
    if (user.role !== "ADMIN") return respond({ error: "forbidden" }, 403);

    const rows = await readRows(request).catch(() => null);
    if (!rows) return respond({ error: "invalid_rows" }, 400);
    return respond(await readNationalMemoryPilotBatch(rows, {
      allowedCodes,
      readExact: async (keys) => {
        const { prisma } = await import("@/app/lib/prisma");
        return readPilotNationalManualRecords(prisma.addressMemory, keys);
      },
    }));
  } catch {
    return respond({ error: "pilot_unavailable" }, 503);
  }
}
