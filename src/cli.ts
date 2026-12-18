import { parseArgs } from './util.js';

const { command, args } = parseArgs();

async function main(): Promise<void> {
  switch (command) {
    case 'help':
      console.log(
        [
          'FontLedger data pipeline',
          '',
          'Commands:',
          '  discover       读取 sources.json，生成候选',
          '  enrich         拉取 Google Fonts 元数据，建立候选 → 显示名/官方页索引',
          '  promote        将匹配元数据的 OFL 排队候选提升为 catalog（--all | --batch N）',
          '  admit          显式将 queued 候选准入为 confirmed/deep（--file <path>）',
          '  fetch          抓取官方授权文本，写 evidence（--force | --concurrency N）',
          '  import-files   从 pinned commit 下载字体二进制，记录 sha256/size 元数据（--force | --family X | --catalog-pilot FILE | --concurrency N）',
          '  inspect-files  下载官方字体文件并写入技术档案（--force | --family X | --id file_X | --concurrency N）',
          '  normalize      生成 families / versions / licenses / usage-rules',
          '  validate       schema / 引用 / 规则 / 合规门禁',
          '  triage         生成 queued 候选分类报告；--apply <file> 按人工决定逐条 dismissed',
          '  coverage-report 生成确定性的数据集覆盖指标报告',
          '  monitor        检查上游 commit 变化',
          '  metrics        计算 D1/D2/D2b/D9 指标写入 manifest',
          '  correction     应用社区修正 issue（--issue-file <path> [--dry-run] [--report <path>]）',
          '  coverage-requests 整理缺失家族请求 issue 到 imports/coverage-requests.json（--issue-file <path> [--dry-run] [--report <path>]）',
          '  release        生成 dist/dataset.json、freshness.json、history.json 与 SHA256SUMS',
          '  history-snapshot  写入不可变 release 历史快照（--release data-vX.Y.Z）',
          '  render-snapshot:record 写入独立的渲染快照聚合历史记录（--manifest <manifest.json>）',
          '  inspect-font   本地字体元数据（需要文件路径）',
          '  lockfile       生成 / 对比 font-license.lock.json（generate | drift）',
          '  license-diff   条款级 License 文本 diff、复核队列与回测（diff | source | backtest）',
          '  license-snapshot 抓取并核验许可证正文摘录快照索引（capture | verify）',
          '',
          'Usage: npm run <command> 或 tsx src/cli.ts <command> [args]',
        ].join('\n'),
      );
      return;
    case 'discover': {
      const { discover } = await import('./commands.js');
      return discover();
    }
    case 'enrich': {
      const { enrich } = await import('./commands.js');
      return enrich();
    }
    case 'promote': {
      const { promote } = await import('./commands.js');
      return promote(args);
    }
    case 'admit': {
      const { admit } = await import('./commands.js');
      let input: string | undefined;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--file' || arg === '--input') {
          const value = args[index + 1];
          if (!value) throw new Error('admit requires a file path after ' + arg);
          input = value;
          index += 1;
        } else if (arg.startsWith('-')) {
          throw new Error(`unknown admit option: ${arg}`);
        } else if (!input) {
          input = arg;
        } else {
          throw new Error(`unexpected admit argument: ${arg}`);
        }
      }
      if (!input) throw new Error('admit requires --file <path>');
      await admit(input);
      return;
    }
    case 'fetch': {
      const { fetch } = await import('./commands.js');
      const force = args.includes('--force');
      const concurrencyIndex = args.indexOf('--concurrency');
      const concurrency =
        concurrencyIndex >= 0 ? Number(args[concurrencyIndex + 1]) : undefined;
      return fetch({ force, concurrency });
    }
    case 'import-files': {
      const { importFiles } = await import('./commands.js');
      const familyIndex = args.indexOf('--family');
      const family = familyIndex >= 0 ? args[familyIndex + 1] : undefined;
      const concurrencyIndex = args.indexOf('--concurrency');
      const concurrency =
        concurrencyIndex >= 0 ? Number(args[concurrencyIndex + 1]) : undefined;
      const pilotIndex = args.indexOf('--catalog-pilot');
      const catalogPilot = pilotIndex >= 0 ? args[pilotIndex + 1] : undefined;
      if (pilotIndex >= 0 && (!catalogPilot || catalogPilot.startsWith('--'))) {
        throw new Error('import-files: --catalog-pilot requires a file path');
      }
      return importFiles({
        family,
        concurrency,
        force: args.includes('--force'),
        catalogPilot,
      });
    }
    case 'inspect-files': {
      const { inspectFiles } = await import('./commands.js');
      const familyIndex = args.indexOf('--family');
      const family = familyIndex >= 0 ? args[familyIndex + 1] : undefined;
      const idIndex = args.indexOf('--id');
      const id = idIndex >= 0 ? args[idIndex + 1] : undefined;
      const concurrencyIndex = args.indexOf('--concurrency');
      const concurrency =
        concurrencyIndex >= 0 ? Number(args[concurrencyIndex + 1]) : undefined;
      return inspectFiles({ family, id, concurrency, force: args.includes('--force') });
    }
    case 'normalize': {
      const { normalize } = await import('./commands.js');
      return normalize();
    }
    case 'validate': {
      const { validate } = await import('./commands.js');
      const { evaluateCases } = await import('./evaluation.js');
      const result = await validate();
      const evaluation = await evaluateCases();
      for (const failure of evaluation.failures) {
        console.error(`golden case ${failure.caseId}: ${failure.failures.join('; ')}`);
      }
      if (evaluation.passed.length > 0) {
        console.log(`golden dataset: ${evaluation.passed.length}/${evaluation.total} cases passed`);
      }
      if (!result.ok || evaluation.failures.length > 0) process.exitCode = 1;
      return;
    }
    case 'triage': {
      const { triage } = await import('./commands.js');
      let apply: string | undefined;
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '--apply') {
          const value = args[index + 1];
          if (!value) throw new Error('triage --apply requires a decisions file path');
          apply = value;
          index += 1;
        } else {
          throw new Error(`unknown triage option: ${args[index]}`);
        }
      }
      await triage(apply ? { apply } : {});
      return;
    }
    case 'coverage-report': {
      if (args.length > 0) throw new Error(`unknown coverage-report option: ${args[0]}`);
      const { coverageReport } = await import('./commands.js');
      await coverageReport();
      return;
    }
    case 'monitor': {
      const { monitor } = await import('./commands.js');
      return monitor();
    }
    case 'metrics': {
      const { metrics } = await import('./commands.js');
      await metrics();
      return;
    }
    case 'correction': {
      const { applyCorrection } = await import('./correction.js');
      const issueIndex = args.indexOf('--issue-file');
      if (issueIndex < 0 || !args[issueIndex + 1]) {
        throw new Error('correction requires --issue-file <path>');
      }
      const reportIndex = args.indexOf('--report');
      const result = await applyCorrection({
        issueFile: args[issueIndex + 1],
        dryRun: args.includes('--dry-run'),
        reportPath: reportIndex >= 0 ? args[reportIndex + 1] : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'rejected') process.exitCode = 1;
      return;
    }
    case 'coverage-requests': {
      const { applyCoverageRequests } = await import('./coverage-requests.js');
      let issueFile: string | undefined;
      let reportPath: string | undefined;
      let dryRun = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--issue-file') {
          const value = args[index + 1];
          if (!value) throw new Error('coverage-requests requires a path after --issue-file');
          issueFile = value;
          index += 1;
        } else if (arg === '--report') {
          const value = args[index + 1];
          if (!value) throw new Error('coverage-requests requires a path after --report');
          reportPath = value;
          index += 1;
        } else if (arg === '--dry-run') {
          dryRun = true;
        } else {
          throw new Error(`unknown coverage-requests option: ${arg}`);
        }
      }
      if (!issueFile) throw new Error('coverage-requests requires --issue-file <path>');
      const result = await applyCoverageRequests({ issueFile, reportPath, dryRun });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'rejected') process.exitCode = 1;
      return;
    }
    case 'release': {
      const { release } = await import('./commands.js');
      return release();
    }
    case 'history-snapshot': {
      const { historySnapshot } = await import('./commands.js');
      return historySnapshot(args);
    }
    case 'render-snapshot:record': {
      const { recordRenderSnapshotHistory } = await import('./render-snapshot-history.js');
      return recordRenderSnapshotHistory(args);
    }
    case 'inspect-font': {
      const { inspectFont } = await import('./commands.js');
      if (!args[0]) throw new Error('inspect-font requires a font file path');
      console.log(JSON.stringify(await inspectFont(args[0]), null, 2));
      return;
    }
    case 'lockfile': {
      const { lockfileCommand } = await import('./lockfile.js');
      const code = await lockfileCommand(args);
      if (code !== 0) process.exitCode = code;
      return;
    }
    case 'license-diff': {
      const { licenseDiffCommand } = await import('./license-diff.js');
      const code = await licenseDiffCommand(args);
      if (code !== 0) process.exitCode = code;
      return;
    }
    case 'license-snapshot': {
      const { licenseSnapshotCommand } = await import('./license-snapshots.js');
      const code = await licenseSnapshotCommand(args);
      if (code !== 0) process.exitCode = code;
      return;
    }
    default:
      throw new Error(`Unknown command: ${command} (try "help")`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  const exitCode =
    error && typeof error === 'object' && 'exitCode' in error && typeof error.exitCode === 'number'
      ? error.exitCode
      : 1;
  process.exitCode = exitCode;
});
