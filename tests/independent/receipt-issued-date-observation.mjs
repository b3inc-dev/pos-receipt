import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes, registerHooks } from 'node:module';
registerHooks({resolve(specifier,context,nextResolve){if(specifier.startsWith('.') && context.parentURL && !/\.[cm]?[jt]sx?$/.test(specifier)){const url=new URL(specifier+'.ts',context.parentURL);if(fs.existsSync(url))return nextResolve(url.href,context);}return nextResolve(specifier,context);}});
import assert from 'node:assert/strict';
const root=new URL('../../',import.meta.url);
const { encodeReceiptPrintSnapshot, receiptIssueDateInTimeZone, renderReceiptHtmlByPaperWidth, parseReceiptPrintSnapshot } = await import(new URL('app/services/receiptPrintSnapshot.server.ts',root));
const createdAt = new Date('2026-11-23T23:30:00Z');
const record = {id:'synthetic-r1', orderId:'synthetic-order', orderName:'synthetic-order',recipientName:'Synthetic Recipient',proviso:'Goods',amount:100,currency:'JPY',createdAt,isReissue:false,templateVersion:1};
const issuedDate=receiptIssueDateInTimeZone(createdAt,'Asia/Tokyo');
record.printSnapshotJson=encodeReceiptPrintSnapshot({locationName:'Synthetic',templateData:{showDate:true},issueDate:issuedDate,renderedHtmlByPaperWidth:renderReceiptHtmlByPaperWidth(record,'Synthetic',{showDate:true},issuedDate)});
let timezone='Asia/Tokyo';let writes=0;
const neverWrite=()=>{writes++;throw new Error('unexpected write');};
const mocks={
 '../utils/posAuth.server':{authenticatePosRequestOrCorsError:async()=>({admin:{},shop:{id:'synthetic-shop'},corsJson:(v,opts)=>Response.json(v,opts)}),corsErrorJson:(_r,v,s)=>Response.json(v,{status:s}),corsPreflightResponse:()=>new Response()},
 '../db.server':{default:{receiptIssue:{findUnique:async()=>record,create:neverWrite,update:neverWrite},$transaction:neverWrite}},
 './api.settings.receipt-template':{DEFAULT_TEMPLATE:{}},
 '../services/receiptPrintSnapshot.server':{encodeReceiptPrintSnapshot,receiptIssueDateInTimeZone,renderReceiptHtmlByPaperWidth},
 '../services/receiptLayoutPrint.server':{getPrintLayout:neverWrite,renderLayoutForPrint:neverWrite},
 '../services/receiptLayoutAdapters':{LAYOUT_RECEIPT_ORDER_QUERY:'',receiptTemplateData:neverWrite},
 '../utils/shopTimezone.server':{getShopTimezoneForDaily:async()=>timezone},
 '../utils/appSettings.server':{getAppSetting:async()=>null},
 '../utils/receiptIssuer':{issuerNameAtIssue:()=>null,normalizeStaffId:()=>null,parseStaffNameMap:()=>({}),STAFF_DISPLAY_NAMES_SETTING_KEY:'synthetic'}
};
const context=vm.createContext({Request,Response,Date,console});
const src=stripTypeScriptTypes(fs.readFileSync(new URL('app/routes/api.receipts.issue.tsx',root),'utf8'),{mode:'strip'});
const route=new vm.SourceTextModule(src,{context});
await route.link(specifier=>{assert.ok(mocks[specifier],specifier);const values=mocks[specifier];return new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v]of Object.entries(values))this.setExport(k,v);},{context});});
await route.evaluate();
const request=()=>new Request('http://localhost/api/receipts/issue',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({orderId:'synthetic-order',idempotencyKey:'synthetic-key'})});
let response=await route.namespace.action({request:request()});let body=await response.json();assert.equal(body.receipt.issueDate,'2026-11-24');assert.equal(response.status,200);
timezone='UTC';response=await route.namespace.action({request:request()});body=await response.json();
const frozen=parseReceiptPrintSnapshot(record.printSnapshotJson);assert.equal(frozen.issueDate,'2026-11-24');assert.equal(body.receipt.issueDate,'2026-11-23');assert.notEqual(body.receipt.issueDate,frozen.issueDate);assert.equal(writes,0);
console.log(JSON.stringify({candidate:'fc46b9bc7591feaa1fdd4c0903188ec9d07bb3e8',actual_route_executed:true,dependencies:'synthetic authorized route dependencies; no external or database connections',controls_passed:1,counterexamples_reproduced:1,created_at:'2026-11-23T23:30:00Z',initial_timezone:'Asia/Tokyo',current_timezone:'UTC',frozen_issue_date:frozen.issueDate,api_retry_issue_date:body.receipt.issueDate,writes,real_store_or_physical_acceptance:false}));
