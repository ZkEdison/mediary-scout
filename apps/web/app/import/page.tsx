import { connection } from "next/server";
import { Suspense } from "react";
import { AppSidebar } from "../../components/app-sidebar";
import { GitHubNameplate } from "../../components/github-nameplate";
import { ShareImportPanel } from "../../components/share-import-panel";

export default function ShareImportPage() {
  return (
    <Suspense fallback={<div className="skeleton skeleton-heading" />}>
      <ImportSurface />
    </Suspense>
  );
}

async function ImportSurface() {
  await connection();
  return (
    <div className="app-shell">
      <AppSidebar active="import" />
      <main className="main product-main">
        <div style={{ maxWidth: 820 }}>
          <h1>分享入库</h1>
          <p className="panel-note" style={{ marginTop: 4, marginBottom: 20 }}>
            粘贴已有的网盘分享链接，分析版本并确认后，自动转存/秒传到 115，整理入库并生成 STRM。
          </p>
          <ShareImportPanel />
        </div>
        <GitHubNameplate />
      </main>
    </div>
  );
}
