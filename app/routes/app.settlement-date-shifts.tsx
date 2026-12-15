/**
 * /app/settlement-date-shifts — 打ち直しの日付
 *
 * 次の日に支払方法を打ち直した（返金して打ち直した）注文の、その日の決済・返金を、元の日の精算に数える登録。
 * 集計での動きは app/services/settlementDateShiftPure.server.ts。
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigate, useNavigation, useLocation } from "react-router";
import { Page, Layout, Card, Text, Button, BlockStack, InlineStack, EmptyState, TextField, Badge } from "@shopify/polaris";
import { useState } from "react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { resolveShop } from "../utils/shopResolver.server";
import { addCalendarDaysToIsoDate, getShopCalendarToday } from "../utils/shopTimezone.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { TabGroupBar, SETTLEMENT_TABS } from "../components/TabGroupBar";
import { ConfirmAction, StatusBanner, SuccessToast } from "../components/admin-ui";
import { DateFilter } from "../components/DateFilter";
import {
  backfillDateShiftMetafields,
  countDateShiftOrdersNotWritten,
  getDateShiftMetafieldSetting,
  loadPendingReconfirm,
  registerSettlementDateShifts,
  setDateShiftMetafieldEnabled,
  voidSettlementDateShift,
  type RegisterResult,
} from "../services/settlementDateShift.server";
import { isInhouseMode } from "../utils/planFeatures.server";

const LIST_SIZE = 50;

function byLabel(session: { onlineAccessInfo?: { associated_user?: { first_name?: string; last_name?: string } } }) {
  const u = session.onlineAccessInfo?.associated_user;
  return u ? [u.last_name, u.first_name].filter(Boolean).join(" ") || "管理画面" : "管理画面";
}

async function locationLabels(shopId: string): Promise<Map<string, string>> {
  const rows = await prisma.location.findMany({
    where: { shopId },
    select: { shopifyLocationGid: true, name: true, displayName: true },
  });
  return new Map(rows.map((r) => [r.shopifyLocationGid, r.displayName?.trim() || r.name]));
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const today = await getShopCalendarToday(admin, shop.id);
  const labels = await locationLabels(shop.id);
  const rows = await prisma.settlementDateShift.findMany({
    where: { shopId: shop.id },
    orderBy: { createdAt: "desc" },
    take: LIST_SIZE,
  });
  // 注文への記録（ciara-system が同じ日に数えるため）は自社用のアプリだけ出す
  const inhouse = isInhouseMode();
  const metafield = inhouse
    ? {
        ...(await getDateShiftMetafieldSetting(shop.id)),
        notWritten: await countDateShiftOrdersNotWritten(shop.id),
      }
    : null;
  const pending = await loadPendingReconfirm(shop.id, rows);
  return {
    today,
    yesterday: addCalendarDaysToIsoDate(today, -1),
    metafield,
    items: rows.map((r) => ({
      id: r.id,
      orderName: r.orderName ?? "—",
      location: labels.get(r.locationId) ?? "—",
      fromDate: r.fromDate,
      toDate: r.toDate,
      note: r.note,
      createdBy: r.createdBy,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      written: r.metafieldSyncedAt != null && !r.metafieldSyncError,
      writeError: r.metafieldSyncError,
      /** 登録・取り消しのあと、まだ再確定していない日（数える日が先） */
      pendingReconfirm: pending.get(r.id) ?? [],
    })),
  };
}

type ActionData =
  | (RegisterResult & { intent: string; confirmedLabels?: string[]; summaryFailedLabels?: string[] })
  | undefined;

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const by = byLabel(session as Parameters<typeof byLabel>[0]);
  let result: RegisterResult;
  if (intent === "register") {
    result = await registerSettlementDateShifts(admin, shop.id, {
      orderNames: String(form.get("orderNames") ?? ""),
      fromDate: String(form.get("fromDate") ?? ""),
      toDate: String(form.get("toDate") ?? ""),
      note: String(form.get("note") ?? ""),
      by,
    });
  } else if ((intent === "metafield_on" || intent === "metafield_off" || intent === "backfill") && !isInhouseMode()) {
    result = { ok: false, message: "この操作は使えません。" };
  } else if (intent === "metafield_on" || intent === "metafield_off") {
    await setDateShiftMetafieldEnabled(shop.id, intent === "metafield_on", by);
    result = {
      ok: true,
      message: intent === "metafield_on" ? "注文への記録をオンにしました。" : "注文への記録をオフにしました。",
      confirmedDays: [],
      summaryFailedDays: [],
    };
  } else if (intent === "backfill") {
    result = await backfillDateShiftMetafields(admin, shop.id);
  } else if (intent === "void") {
    result = await voidSettlementDateShift(admin, shop.id, String(form.get("id") ?? ""), by);
  } else {
    result = { ok: false, message: "操作が分かりませんでした。画面を再読み込みしてください。" };
  }
  if (!result.ok) return { ...result, intent };
  const labels = await locationLabels(shop.id);
  return {
    ...result,
    intent,
    confirmedLabels: result.confirmedDays.map((d) => `${labels.get(d.locationId) ?? "ロケーション"} の ${d.date}`),
    summaryFailedLabels: (result.summaryFailedDays ?? []).map((d) => `${labels.get(d.locationId) ?? "ロケーション"} の ${d.date}`),
  };
}

function formatJst(iso: string) {
  return new Date(iso).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SettlementDateShiftsPage() {
  const { today, yesterday, items, metafield } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>() as ActionData;
  const navigation = useNavigation();
  const navigate = useNavigate();
  const location = useLocation();
  const busy = navigation.state !== "idle" && navigation.formData?.get("intent") === "register";
  const [orderNames, setOrderNames] = useState("");
  const [fromDate, setFromDate] = useState(today);
  const [toDate, setToDate] = useState(yesterday);
  const [note, setNote] = useState("");

  // お知らせ枠は 1 つだけ（UI ルール 5 章）: 失敗 → 注意 → 案内の順
  let banner: { tone: "critical" | "warning" | "info"; heading: string; body: string } | null = null;
  if (actionData && !actionData.ok) {
    banner = {
      tone: "critical",
      heading:
        actionData.intent === "void"
          ? "取り消せませんでした"
          : actionData.intent === "register"
            ? "登録できませんでした"
            : "注文に書けませんでした",
      body: actionData.message,
    };
  } else if (
    actionData?.ok &&
    ((actionData.confirmedLabels?.length ?? 0) > 0 || (actionData.summaryFailedLabels?.length ?? 0) > 0)
  ) {
    const parts: string[] = [];
    if ((actionData.confirmedLabels?.length ?? 0) > 0)
      parts.push(
        `${actionData.confirmedLabels!.join("、")} は精算を確定済みです。POS の精算画面でその日を開き、右上の「更新」を押してから「今の数で再確定する」を押すと、正しい数で印刷できます。「再印字」では前の数のまま出ます。日が 2 つあるときは、両方の日を確定し直してください。`,
      );
    if ((actionData.summaryFailedLabels?.length ?? 0) > 0)
      parts.push(
        `${actionData.summaryFailedLabels!.join("、")} の売上サマリーの数を直せませんでした。売上サマリーでその日を開いて「再読み込み」を押してください。`,
      );
    banner = {
      tone: "warning",
      heading: (actionData.confirmedLabels?.length ?? 0) > 0 ? "精算を確定し直してください" : "売上サマリーを再読み込みしてください",
      body: parts.join(""),
    };
  } else if (items.some((i) => i.pendingReconfirm.length > 0)) {
    banner = {
      tone: "warning",
      heading: "再確定がまだの日があります",
      body: "一覧の「再確定がまだ」の日は、登録や取り消しより前に精算を確定しています。POS の精算画面でその日を開き、右上の「更新」を押してから「今の数で再確定する」を押してください。「更新」で数が変わっていなければ再確定は要らず、印もそのとき消えます。",
    };
  }

  return (
    <PolarisPageWrapper>
      <Page
        title="打ち直しの日付"
        subtitle="次の日に支払方法を打ち直した注文の決済・返金を、元の日の精算に数えます。"
        backAction={{ content: "ホーム", onAction: () => navigate("/app" + (location.search || "")) }}
      >
        <TabGroupBar tabs={SETTLEMENT_TABS} />
        <Layout>
          <SuccessToast message={actionData?.ok ? actionData.message : null} trigger={actionData} />
          {banner ? (
            <Layout.Section>
              <StatusBanner tone={banner.tone} heading={banner.heading}>
                {banner.body}
              </StatusBanner>
            </Layout.Section>
          ) : null}

          <Layout.Section>
            <Card>
              <Form method="post">
                <input type="hidden" name="intent" value="register" />
                <input type="hidden" name="fromDate" value={fromDate} />
                <input type="hidden" name="toDate" value={toDate} />
                <BlockStack gap="300">
                  <Text as="h2" variant="headingSm">
                    打ち直しを登録
                  </Text>
                  <Text as="p" tone="subdued">
                    返金した元の注文と、打ち直した新しい注文の両方を入れてください。その注文の「取引があった日」の決済・返金を、「数える日」の精算と売上サマリーに数えます。
                  </Text>
                  <TextField
                    label="注文番号"
                    name="orderNames"
                    value={orderNames}
                    onChange={setOrderNames}
                    autoComplete="off"
                    placeholder="#1001 #1002"
                    helpText="2 件以上はスペースで区切ります（10 件まで）。"
                  />
                  <InlineStack gap="300" wrap>
                    <DateFilter id="date-shift-from" label="取引があった日" value={fromDate} onChange={setFromDate} />
                    <DateFilter id="date-shift-to" label="数える日" value={toDate} onChange={setToDate} />
                  </InlineStack>
                  <TextField
                    label="メモ"
                    name="note"
                    value={note}
                    onChange={setNote}
                    autoComplete="off"
                    maxLength={200}
                    helpText="わけを残せます（なくてもかまいません）。"
                  />
                  <InlineStack>
                    <Button submit variant="primary" loading={busy} disabled={busy || orderNames.trim() === ""}>
                      登録する
                    </Button>
                  </InlineStack>
                </BlockStack>
              </Form>
            </Card>
          </Layout.Section>

          {metafield ? (
            <Layout.Section>
              <Card>
                <BlockStack gap="300">
                  <InlineStack gap="200" blockAlign="center">
                    <Text as="h2" variant="headingSm">
                      注文への記録
                    </Text>
                    {metafield.on ? <Badge tone="success">オン</Badge> : <Badge>オフ</Badge>}
                  </InlineStack>
                  <Text as="p" tone="subdued">
                    オンにすると、登録と取り消しを注文にも書き、ciara-system でも同じ日に数えられるようにします。この画面と精算の数は、オフでも変わりません。
                  </Text>
                  {metafield.changedAt ? (
                    <Text as="p" variant="bodySm" tone="subdued">
                      {`${formatJst(metafield.changedAt)} に ${metafield.changedBy || "管理画面"} が${metafield.on ? "オン" : "オフ"}にしました。`}
                    </Text>
                  ) : null}
                  {metafield.on && metafield.notWritten > 0 ? (
                    <Text as="p">まだ注文に書いていない注文が {metafield.notWritten} 件あります。</Text>
                  ) : null}
                  <InlineStack gap="200">
                    {metafield.on ? (
                      <>
                        {metafield.notWritten > 0 ? (
                          <ConfirmAction
                            trigger="secondary"
                            label="まだ書いていない注文を書く"
                            heading="まだ書いていない注文を書きますか"
                            message={`登録のある注文 ${metafield.notWritten} 件に、登録を書きます（1 回に 20 件まで）。精算の数は変わりません。`}
                            confirmLabel="書く"
                            fields={{ intent: "backfill" }}
                          />
                        ) : null}
                        <ConfirmAction
                          trigger="secondary"
                          label="オフにする"
                          heading="注文への記録をオフにしますか"
                          message="これからの登録と取り消しを注文に書かなくなります。もう書いた分はそのまま残ります。オフのあいだに取り消した登録は、注文には「有効」のまま残り、ciara-system ではその日に数え続けます。オンに戻して「まだ書いていない注文を書く」を押すと直ります。"
                          confirmLabel="オフにする"
                          fields={{ intent: "metafield_off" }}
                        />
                      </>
                    ) : (
                      <ConfirmAction
                        trigger="secondary"
                        label="オンにする"
                        heading="注文への記録をオンにしますか"
                        message="これからの登録と取り消しを注文にも書きます。前からの登録は、オンにしたあと「まだ書いていない注文を書く」で書きます。"
                        confirmLabel="オンにする"
                        fields={{ intent: "metafield_on" }}
                      />
                    )}
                  </InlineStack>
                </BlockStack>
              </Card>
            </Layout.Section>
          ) : null}

          <Layout.Section>
            <Card padding="0">
              {items.length === 0 ? (
                <EmptyState heading="登録はまだありません" image="">
                  <Text as="p" tone="subdued">
                    上で注文番号と日付を入れて登録すると、ここに並びます。
                  </Text>
                </EmptyState>
              ) : (
                // スマホでは横スクロールさせず 1 件 1 枚のカードにする（data-label が各行の見出し。UI ルール v1.1 8章）
                <div className="History-scroll">
                  <table className="History-table">
                    <thead>
                      <tr>
                        <th scope="col">注文</th>
                        <th scope="col">ロケーション</th>
                        <th scope="col">取引があった日</th>
                        <th scope="col">数える日</th>
                        <th scope="col">メモ</th>
                        <th scope="col">状態</th>
                        <th scope="col">登録日時</th>
                        <th scope="col">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => (
                        <tr key={item.id}>
                          <td data-label="注文" className="History-id">
                            <Text as="span" variant="bodyMd" fontWeight="semibold">
                              {item.orderName}
                            </Text>
                          </td>
                          <td data-label="ロケーション">{item.location}</td>
                          <td data-label="取引があった日" className="History-keep">{item.fromDate}</td>
                          <td data-label="数える日" className="History-keep">{item.toDate}</td>
                          <td data-label="メモ" className="History-text">
                            <Text as="span" variant="bodySm" tone="subdued">
                              {item.note ?? "—"}
                            </Text>
                          </td>
                          <td data-label="状態" className="History-keep">
                            <BlockStack gap="100" inlineAlign="start">
                              {item.status === "active" ? <Badge tone="success">有効</Badge> : <Badge>取り消し済み</Badge>}
                              {metafield?.on && item.writeError ? (
                                <Text as="span" variant="bodySm" tone="critical">
                                  注文に書けませんでした
                                </Text>
                              ) : null}
                              {metafield?.on && !item.written && !item.writeError ? (
                                <Text as="span" variant="bodySm" tone="subdued">
                                  注文にまだ書いていません
                                </Text>
                              ) : null}
                              {item.pendingReconfirm.length > 0 ? (
                                <>
                                  <Badge tone="warning">再確定がまだ</Badge>
                                  <Text as="span" variant="bodySm" tone="subdued">
                                    {item.pendingReconfirm.join("・")}
                                  </Text>
                                </>
                              ) : null}
                            </BlockStack>
                          </td>
                          <td data-label="登録日時" className="History-keep">
                            <Text as="span" variant="bodySm" tone="subdued">
                              {formatJst(item.createdAt)}
                              {item.createdBy ? ` ${item.createdBy}` : ""}
                            </Text>
                          </td>
                          <td data-label="操作" className="History-keep">
                            {item.status === "active" ? (
                              <ConfirmAction
                                trigger="secondary"
                                label="取り消す"
                                heading="登録を取り消しますか"
                                message={`${item.orderName} の ${item.fromDate} の決済・返金を、もとどおり ${item.fromDate} に数えます。`}
                                confirmLabel="取り消す"
                                fields={{ intent: "void", id: item.id }}
                              />
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </Layout.Section>
        </Layout>
      </Page>
    </PolarisPageWrapper>
  );
}
