import { connection } from "next/server";
import { getCurrentAccountId } from "../lib/workflow-runtime";
import { getAliyunSourceSummary } from "../lib/aliyun-source";
import { AliyunSourcePanel } from "./aliyun-source-panel";

export async function AliyunSourceSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const summary = await getAliyunSourceSummary(accountId);
  return <AliyunSourcePanel summary={summary} />;
}
