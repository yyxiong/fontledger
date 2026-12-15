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
          '  fetch          抓取官方授权文本，写 evidence（--force | --concurrency N）',
          '  import-files   从 pinned commit 下载字体二进制，记录 sha256/size 元数据（--force | --family X | --concurrency N）',
          '  inspect-files  下载官方字体文件并写入技术档案（--force | --family X | --id file_X | --concurrency N）',
          '  normalize      生成 families / versions / licenses / usage-rules',
          '  validate       schema / 引用 / 规则 / 合规门禁',
          '  monitor        检查上游 commit 变化',
          '  metrics        计算 D1/D2/D2b/D9 指标写入 manifest',
          '  correction     应用社区修正 issue（--issue-file <path> [--dry-run] [--report <path>]）',
          '  release        生成 dist/dataset.json、freshness.json、history.json 与 SHA256SUMS',
          '  history-snapshot  写入不可变 release 历史快照（--release data-vX.Y.Z）',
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
      return importFiles({ family, concurrency, force: args.includes('--force') });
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
    case 'release': {
      const { release } = await import('./commands.js');
      return release();
    }
    case 'history-snapshot': {
      const { historySnapshot } = await import('./commands.js');
      return historySnapshot(args);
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
