import { localDevelopmentEnabled } from "./local-development.js";

export const NATIONAL_MEMORY_PREFIX = "AM:";
export const NATIONAL_MEMORY_V1_PREFIX = NATIONAL_MEMORY_PREFIX + "v1:BR:";

export function isNationalMemoryShadowEnabled() {
  return process.env.ROTTA_NATIONAL_MEMORY_SHADOW === "1" && localDevelopmentEnabled();
}

export function nationalMemoryUsesLocalDatabase() {
  if (process.env.NODE_ENV !== "development") return false;
  try {
    if (!localDevelopmentEnabled()) return false;
    const url = new URL(process.env.DATABASE_URL ?? "");
    return !url.hash && (!url.search || url.search === "?schema=public");
  } catch {
    return false;
  }
}

function nationalMemoryEnvironmentReady() {
  if (process.env.NODE_ENV !== "production") return nationalMemoryUsesLocalDatabase();
  return process.env.ROTTA_LOCAL_DEV !== "1" && !!process.env.NEXTAUTH_SECRET?.trim();
}

export function isNationalMemoryReadEnabled() {
  return process.env.ROTTA_NATIONAL_MEMORY_READ === "1" && nationalMemoryEnvironmentReady();
}

export function isNationalMemoryWriteEnabled() {
  return process.env.ROTTA_NATIONAL_MEMORY_WRITE === "1" && nationalMemoryEnvironmentReady();
}

export function readNationalMemoryUf(row: Record<string, unknown>) {
  const candidates = new Set(Object.entries(row)
    .filter(([name, value]) => /^(uf|state|estado)$/iu.test(name.trim()) && value != null && String(value).trim() !== "")
    .map(([, value]) => typeof value === "string" ? value.trim().toUpperCase() : value));
  // Retain conflicting values so the resolver can reject the municipality.
  return candidates.size > 1 ? [...candidates] : candidates.values().next().value;
}
