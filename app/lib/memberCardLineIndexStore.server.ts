/**
 * 会員証の LINE ID → 顧客の表を DB に残す（T さんの決定 2026-12-29・案 B）。
 * サーバーのメモリの表は出し直すと消え、翌朝タグの無い人が来ると全件を読み直していた（約 28 分）。
 *
 * - LINE ユーザー ID はそのまま残さない。キーは SHA-256 のハッシュ（customer.server.ts の memberCardLineKey）
 * - customers/redact でその顧客を外す。アンインストールで店の分を消す（shop/redact は Shop の削除で一緒に消える）
 */
import prisma from "../db.server";
import type { LineIndex, LineIndexStore } from "./customer.server";

/** 表の中身を JSON にする（{"<ハッシュ>": "gid://shopify/Customer/…"}） */
export function serializeLineIndexEntries(map: Map<string, string>): string {
  return JSON.stringify(Object.fromEntries(map));
}

/** JSON から表の中身に戻す。形が違う値は捨てる。 */
export function parseLineIndexEntries(json: string): Map<string, string> {
  const map = new Map<string, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return map;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[0-9a-f]{64}$/.test(k) && typeof v === "string" && v.startsWith("gid://shopify/Customer/")) map.set(k, v);
  }
  return map;
}

/** 顧客 ID（数字・GID のどちらでも）の人を表から外す。外した数を返す。 */
export function removeCustomerFromEntries(map: Map<string, string>, customerId: string | number): number {
  const numeric = String(customerId).replace(/\D/g, "");
  if (!numeric) return 0;
  let removed = 0;
  for (const [key, gid] of map) {
    if (gid.replace(/\D/g, "") === numeric) {
      map.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** 残そうとする表が、DB の行より古いか（全件を作った時刻 → 読み足した時刻の順で比べる） */
export function isOlderThanSaved(index: LineIndex, saved: { builtAt: Date; refreshedAt: Date }): boolean {
  const savedBuilt = saved.builtAt.getTime();
  if (index.builtAt !== savedBuilt) return index.builtAt < savedBuilt;
  return index.refreshedAt < saved.refreshedAt.getTime();
}

async function shopIdFor(shopDomain: string): Promise<string | null> {
  const shop = await prisma.shop.findFirst({ where: { shopDomain }, select: { id: true } });
  return shop?.id ?? null;
}

export const prismaLineIndexStore: LineIndexStore = {
  async load(shopDomain, fieldKey) {
    const shopId = await shopIdFor(shopDomain);
    if (!shopId) return null;
    const row = await prisma.memberCardLineIndex.findUnique({ where: { shopId_fieldKey: { shopId, fieldKey } } });
    if (!row) return null;
    const index: LineIndex = {
      builtAt: row.builtAt.getTime(),
      refreshedAt: row.refreshedAt.getTime(),
      map: parseLineIndexEntries(row.entriesJson),
    };
    return index;
  },
  async save(shopDomain, fieldKey, index) {
    const shopId = await shopIdFor(shopDomain);
    if (!shopId) return;
    // DB の行のほうが新しい（ほかのサーバー・あとから始まった表づくりが先に残した）ときは上書きしない（#199 見直し P3）
    const existing = await prisma.memberCardLineIndex.findUnique({
      where: { shopId_fieldKey: { shopId, fieldKey } },
      select: { builtAt: true, refreshedAt: true },
    });
    if (existing && isOlderThanSaved(index, existing)) return;
    const data = {
      builtAt: new Date(index.builtAt),
      refreshedAt: new Date(index.refreshedAt),
      entriesJson: serializeLineIndexEntries(index.map),
      entryCount: index.map.size,
    };
    await prisma.memberCardLineIndex.upsert({
      where: { shopId_fieldKey: { shopId, fieldKey } },
      create: { shopId, fieldKey, ...data },
      update: data,
    });
  },
};

/** customers/redact: DB の表からその顧客を外す。外した数を返す。 */
export async function redactMemberCardCustomer(shopDomain: string, customerId: string | number): Promise<number> {
  const shopId = await shopIdFor(shopDomain);
  if (!shopId) return 0;
  const rows = await prisma.memberCardLineIndex.findMany({ where: { shopId } });
  let removed = 0;
  for (const row of rows) {
    const map = parseLineIndexEntries(row.entriesJson);
    const n = removeCustomerFromEntries(map, customerId);
    if (n === 0) continue;
    removed += n;
    await prisma.memberCardLineIndex.update({
      where: { id: row.id },
      data: { entriesJson: serializeLineIndexEntries(map), entryCount: map.size },
    });
  }
  return removed;
}

/** アンインストール: DB の表から店の分を消す。 */
export async function deleteMemberCardShopIndex(shopDomain: string): Promise<void> {
  await prisma.memberCardLineIndex.deleteMany({ where: { shop: { shopDomain } } });
}

/** 夜中の作り直しの対象: 表を残している店（会員証を使っている店）。 */
export async function shopsWithMemberCardIndex(): Promise<string[]> {
  const rows = await prisma.memberCardLineIndex.findMany({
    select: { shop: { select: { shopDomain: true } } },
    distinct: ["shopId"],
  });
  return rows.map((r) => r.shop.shopDomain);
}
