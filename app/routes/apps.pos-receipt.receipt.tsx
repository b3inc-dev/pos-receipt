/**
 * App Proxy: マイページから領収書を発行する画面（app/services/customerReceiptProxy.server.ts）
 * 自社用はサブパス member-card（会員証と同じ入り口）、販売用はサブパス pos-receipt。中身は同じ。
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { customerReceiptProxyAction, customerReceiptProxyLoader } from "../services/customerReceiptProxy.server";

export async function loader({ request }: LoaderFunctionArgs) {
  return customerReceiptProxyLoader(request);
}

export async function action({ request }: ActionFunctionArgs) {
  return customerReceiptProxyAction(request);
}
