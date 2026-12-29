/**
 * 試験用: 管理画面を描いて「画面の文の並び」を取り出す（言葉の切り替え ② の「移す前の HTML の固定」）。
 * Shopify・DB にはつながない。route の部品を、試験で渡した loader の値で描く。
 * mock.module は、この関数で route を読み込む前に試験の側で済ませておく。
 */
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";

/** 文として読む属性（読み上げ・ヒント・画像の代わりの文） */
const TEXT_ATTRIBUTES = ["aria-label", "title", "placeholder", "alt", "aria-description"];

function decode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * HTML から、画面に出る文と、文として読む属性の値を、出てくる順に並べる。
 * 文は前後の空白も含めてそのまま（空白だけの文は除く）。属性は「[aria-label] …」の形。
 */
export function screenTextSequence(html: string): string[] {
  const out: string[] = [];
  const body = html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, "");
  const re = /<([^>]+)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    if (m[1] !== undefined) {
      const tag = m[1];
      for (const name of TEXT_ATTRIBUTES) {
        const a = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
        if (a && a[1].trim()) out.push(`[${name}] ${decode(a[1])}`);
      }
    } else if (m[2].trim()) {
      out.push(decode(m[2]));
    }
  }
  return out;
}

/** route の部品を、渡した loader の値で描いて HTML にする */
export async function renderRoute(
  path: string,
  Component: ComponentType,
  loaderData: Record<string, unknown>,
): Promise<string> {
  const routes = [{ path, Component, loader: () => loaderData }];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(`https://example.test${path}`));
  if (context instanceof Response) throw new Error("redirect");
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToStaticMarkup(createElement(StaticRouterProvider, { router, context, hydrate: false }));
}
