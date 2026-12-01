/**
 * Agent Runtime 的本地数据工具。
 *
 * Copilot、CodeBuddy 等 Runtime 复用这套 Workbench tool implementation；暴露 catalog、register、describe、sample、profile、query、transform、export、explain、reconcile 等本地分析操作。
 * Agent 不直接拿到 DuckDB 文件路径，也没有 ATTACH / COPY / INSTALL / LOAD 能力。
 */
import { defineTool } from '@microsoft/copilot-sdk';
import fs from 'node:fs/promises';
import pathModule from 'node:path';
import * as z from 'zod';
import { runDiscovery } from '../workflow/discover.js';
import { createGitHubResearchTool } from './research-github.js';
import { loadInvestigation, saveInvestigation } from '../investigation/store.js';
import { nextId } from '../evidence/types.js';
import { workspaceRoot } from '../investigation/workspace.js';
import {
  discoverLocalDatasets,
  listLocalDatasets,
  localDescribe,
  localProfile,
  localQuery,
  localSample,
  localTransform,
  localExportParquet,
  registerLocalDataset,
  localExplain,
  localReconcile,
} from '../analytics/local-data.js';

export function createLocalDataTools(sessionName: string) {
  return [
    createGitHubResearchTool(sessionName),
    defineTool('record_code_evidence', {
      description:
        '把当前 workspace 中已经仔细检查过的一段代码登记为 Evidence。用于记录 REST、Service、EJB、Entity、JPA、配置和 SQL 调用关系；必须提供实际文件和行号，不能只记录一句模型判断。',
      parameters: z.object({
        path: z.string().min(1).describe('相对当前 Investigation workspace 的文件路径。'),
        lineStart: z.number().int().min(1),
        lineEnd: z.number().int().min(1),
        summary: z.string().trim().min(1).max(1000).describe('说明这段源码直接证明了什么。'),
      }),
      skipPermission: true,
      handler: async ({ path, lineStart, lineEnd, summary }) => {
        const root = workspaceRoot(sessionName);
        const candidate = pathModule.resolve(root, path);
        const rootWithSep = root.endsWith(pathModule.sep) ? root : root + pathModule.sep;
        if (candidate !== root && !candidate.startsWith(rootWithSep)) {
          throw new Error('只能读取当前 Investigation workspace 内的代码。');
        }
        if (lineEnd < lineStart || lineEnd - lineStart > 200) {
          throw new Error('代码 Evidence 最多记录连续 200 行。');
        }

        const raw = await fs.readFile(candidate, 'utf8');
        const lines = raw.split(/\r?\n/);
        if (lineStart > lines.length) throw new Error('起始行超出文件范围。');
        const excerpt = lines.slice(lineStart - 1, Math.min(lineEnd, lines.length)).join('\n');
        const stat = await fs.stat(candidate);
        const { createHash } = await import('node:crypto');
        const sourceHash = createHash('sha256').update(raw).digest('hex');
        const current = await loadInvestigation(sessionName);
        const discoveryRunId = current.discoveryRuns.at(-1)?.id ?? 'manual-code-review';
        const evidence = {
          id: nextId('ev'),
          type: 'code_reference' as const,
          investigationId: sessionName,
          discoveryRunId,
          source: path + ':' + lineStart + '-' + Math.min(lineEnd, lines.length),
          file: path,
          lineStart,
          lineEnd: Math.min(lineEnd, lines.length),
          statement: summary,
          value: {
            summary,
            excerpt: excerpt.slice(0, 12000),
            sizeBytes: stat.size,
          },
          sourceHash,
          collectedAt: new Date().toISOString(),
        };
        current.evidence.push(evidence);
        await saveInvestigation(current);
        return evidence;
      },
    }),
    defineTool('project_discover', {
      description: '扫描当前 Investigation workspace 中的代码、SQL、配置和数据目录，生成一次完整的 Discovery 快照、SQL lineage、基础 findings 和可引用 Evidence。第一次分析一个陌生 legacy 项目时优先调用。',
      parameters: z.object({
        path: z.string().optional().describe('相对当前 Investigation workspace 的目录；默认扫描整个 workspace。'),
        profile: z.boolean().optional().describe('是否同时做数据库 profiling；代码仓库首次扫描默认 false。'),
      }),
      skipPermission: true,
      handler: async ({ path, profile }) => {
        const root = workspaceRoot(sessionName);
        const relativePath = (path ?? '.').trim() || '.';
        const candidate = pathModule.resolve(root, relativePath);
        const rootWithSep = root.endsWith(pathModule.sep) ? root : root + pathModule.sep;
        if (candidate !== root && !candidate.startsWith(rootWithSep)) {
          throw new Error('只能扫描当前 Investigation workspace 内的目录。');
        }
        const summary = await runDiscovery(sessionName, {
          path: candidate,
          ...(profile ? { profile: true } : {}),
        });
        const investigation = await loadInvestigation(sessionName);
        const evidenceIds = investigation.evidence
          .filter((e) => e.discoveryRunId === summary.runId)
          .map((e) => e.id);
        return { ...summary, evidenceIds };
      },
    }),
    defineTool('local_catalog', {
      description: '列出当前 Investigation workspace 中可分析的数据集。首次分析本地数据时优先调用。',
      parameters: z.object({
        refresh: z.boolean().optional().describe('是否重新扫描 workspace 中的 CSV、JSON、JSONL、Parquet 文件；默认会扫描。'),
      }),
      skipPermission: true,
      handler: async ({ refresh }) => ({
        datasets: refresh === false
          ? listLocalDatasets(sessionName)
          : await discoverLocalDatasets(sessionName),
      }),
    }),
    defineTool('local_register_dataset', {
      description: '把当前 Investigation workspace 内的 CSV、JSON、JSONL 或 Parquet 文件登记为数据集。',
      parameters: z.object({
        path: z.string().min(1).describe('相对当前 Investigation workspace 的文件路径。'),
        name: z.string().optional().describe('可选的数据集显示名称。'),
      }),
      skipPermission: true,
      handler: async ({ path, name }) => ({
        dataset: await registerLocalDataset(sessionName, path, name),
      }),
    }),
    defineTool('local_describe', {
      description: '查看已经登记的数据集字段和类型。先用 local_catalog 找到正确的数据集。',
      parameters: z.object({
        dataset: z.string().min(1),
      }),
      skipPermission: true,
      handler: async ({ dataset }) => localDescribe(sessionName, dataset),
    }),
    defineTool('local_sample', {
      description: '读取已经登记的数据集的一小部分真实数据，最多 100 行。',
      parameters: z.object({
        dataset: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      skipPermission: true,
      handler: async ({ dataset, limit }) => localSample(sessionName, dataset, limit ?? 20),
    }),
    defineTool('local_profile', {
      description: '对已经登记的数据集做确定性的列级 profiling，包括行数、空值比例、distinct 数量、最小值和最大值，并保存为 Evidence。',
      parameters: z.object({
        dataset: z.string().min(1),
      }),
      skipPermission: true,
      handler: async ({ dataset }) => localProfile(sessionName, dataset),
    }),
    defineTool('local_transform', {
      description: '在当前 Investigation 专属的 DuckDB 中生成分析表。只能由 SELECT 或 WITH 生成，目标只能是 analysis 或 scratch。',
      parameters: z.object({
        schema: z.enum(['analysis', 'scratch']),
        table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        sql: z.string().min(1),
        replace: z.boolean().optional(),
      }),
      skipPermission: true,
      handler: async ({ schema, table, sql, replace }) =>
        localTransform(sessionName, schema, table, sql, replace ?? true),
    }),
    defineTool('local_export_parquet', {
      description: '把一条只读 DuckDB 查询导出成 Parquet。输出只能写入当前 Investigation 的 exports/ 或 parquet/ 目录。',
      parameters: z.object({
        sql: z.string().min(1),
        path: z.string().min(1).regex(/^(exports|parquet)\//),
      }),
      handler: async ({ sql, path }) => localExportParquet(sessionName, sql, path),
    }),
    defineTool('local_explain', {
      description: '对已经登记的数据集上的只读 SQL 执行 DuckDB EXPLAIN ANALYZE，查看实际执行计划和性能信息。',
      parameters: z.object({
        sql: z.string().min(1).describe('只读 SELECT 或 WITH 查询；数据来源必须是已经登记的 relation。'),
      }),
      skipPermission: true,
      handler: async ({ sql }) => localExplain(sessionName, sql),
    }),
    defineTool('local_reconcile', {
      description: '对两个已经登记的数据集做确定性的 source/target 对账，比较记录数、重复主键、缺失/多余记录和指定数值 measure。',
      parameters: z.object({
        source: z.string().min(1).describe('source 数据集名称、relation 或 id。'),
        target: z.string().min(1).describe('target 数据集名称、relation 或 id。'),
        keys: z.array(z.string().min(1)).min(1).max(12).describe('两边共同的业务主键列。'),
        measures: z.array(z.string().min(1)).max(20).optional().describe('可选的数值列，用于比较 source/target 汇总。'),
        tolerance: z.number().min(0).optional().describe('measure 汇总允许的绝对差值，默认 0。'),
      }),
      skipPermission: true,
      handler: async ({ source, target, keys, measures, tolerance }) =>
        localReconcile(sessionName, source, target, keys, measures ?? [], tolerance ?? 0),
    }),
    defineTool('local_query', {
      description: '在已经登记的数据集上执行一条只读 DuckDB SELECT 或 WITH 查询。结果最多返回 1000 行并保存为 Evidence。',
      parameters: z.object({
        sql: z.string().min(1),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
      skipPermission: true,
      handler: async ({ sql, limit }) => localQuery(sessionName, sql, limit ?? 1000),
    }),
  ];
}
