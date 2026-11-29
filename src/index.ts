/**
 * Polaris MCP: MCP server (stdio) and CLI for evidence-based study course creation.
 *
 *   node dist/polaris.mjs                 -> MCP server on stdio
 *   node dist/polaris.mjs check <dir>     -> CLI quality gate check
 *   node dist/polaris.mjs render <dir>    -> CLI render ROADMAP.md
 *   node dist/polaris.mjs guide [topic]   -> CLI guide viewer
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { captureSources } from "./capture.js";
import { checkQualityGates } from "./check.js";
import { describeReviewEngine, resolveReviewEngine } from "./engine.js";
import { exportCourse } from "./export.js";
import { guideText, TOPICS } from "./guide.js";
import { renderRoadmapMarkdown } from "./render.js";
import {
  findResearch,
  RESEARCH_PROVIDERS,
  ResearchProvider,
  runResearch,
} from "./research.js";
import { buildSchedule, STUDY_DAYS } from "./schedule.js";
import {
  addFacts,
  addSources,
  getProfile,
  initSubject,
  listFacts,
  listSources,
  readBrief,
  readFacts,
  readRoadmap,
  readSources,
  saveRoadmap,
  updateProfile,
  updateSources,
} from "./store.js";
import { syncTasks } from "./tasks.js";
import {
  addErrorLogEntry,
  markLessonDone,
} from "./tracking.js";
import { syncProgress } from "./progress.js";
import { getReviewDueReport, getTodayPlan } from "./today.js";
import { errMsg, subjectPaths, VERSION } from "./util.js";

export * from "./schema.js";
export * from "./engine.js";
export * from "./inbox.js";
export * from "./cards.js";
export * from "./store.js";
export * from "./capture.js";
export * from "./check.js";
export * from "./render.js";
export * from "./guide.js";
export * from "./research.js";
export * from "./schedule.js";
export * from "./export.js";
export * from "./tasks.js";
export * from "./tracking.js";
export * from "./progress.js";
export * from "./today.js";
export * from "./smartdrive.js";
export * from "./util.js";

type Content = { type: "text"; text: string };
type ToolResult = { content: Content[]; isError?: boolean };

const text = (t: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

async function safe(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    return text(errMsg(e), true);
  }
}

const INSTRUCTIONS = `Polaris MCP builds evidence-based personal study courses for self-learners from brief to Aurora Slides course.

Workflow:
1. polaris_guide (topics: "overview", "start" (learn any subject from zero, end to end), "pipeline", "gates", "sources", "roadmap", "research", "schedule", "export", "tracking", "progress", "today", "aurora", "learner", "rules").
2. polaris_profile { action: "get" } to read learner methods, slots, blackouts, and the review engine in force.
3. polaris_start { subject_dir, brief } to initialize subject brief and polaris folder.
4. Research & Discovery:
   - polaris_find { query, providers?, limit?, year_from?, lang? } to discover materials across keyless providers.
   - polaris_research { subject_dir, queries, providers?, auto_add? } to run multi-query search, generate tracked shortlist in polaris/research/, and optionally auto-add top items.
   - polaris_source_add { subject_dir, sources } to register sources with automatic capture.
   - polaris_capture { subject_dir, ids?, full? } to capture full-text (PDF via pdftotext with page markers, YouTube transcripts via yt-dlp with timestamps, web/Wikipedia text).
5. polaris_fact_add { subject_dir, facts } to record discrete factual claims with locators.
6. polaris_roadmap_save { subject_dir, roadmap } to validate quality gates and render ROADMAP.md in Vietnamese.
7. polaris_check { subject_dir } to verify that all quality gates pass.
8. polaris_schedule { subject_dir, start?, interleave_every?, days?, max_weekly_minutes? } to deterministically fit module hours into learner slots (capped at the brief's hoursPerWeek per week) minus blackouts and P0 deadlines, writing schedule.json and ROADMAP.md section 3.2.
9. polaris_export_course { subject_dir, course_dir? } to write Aurora course.json and lesson outline skeletons in polaris/lessons/<dir>.outline.md (real slide types, quoting code via file+lines, and tracing Python with Mira).
10. polaris_tasks_sync { subject_dir } to append scheduled lesson and checkpoint tasks to TASKS.md under ## Polaris.
11. Tracking & Spaced Repetition. One review engine decides who schedules (profile method.reviewEngine; unset = vega when <hub>/.vega/ exists, else fixed):
    - vega: Vega (FSRS) is the single adaptive scheduler. Polaris keeps the human-readable Sổ lỗi (polaris/errorlog.md) and hands one card per entry, and per lesson self-check question, to Vega through the inbox <hub>/.vega/inbox/ (contract vega-card-inbox.v1, one file per tool call). Nothing is added to reviews.json. Next: vega_sync, then vega_session.
    - fixed: Polaris schedules its own D+1, D+3, D+7, D+16, D+35 steps in polaris/reviews.json (the original behaviour).
    - polaris_progress_sync { subject_dir, course_dir?, file?, hub? } to ingest Aurora progress events into Sổ lỗi and hand reviews to the engine in force.
    - polaris_errorlog_add { subject_dir, entry, hub? } to log runtime prediction gaps in polaris/errorlog.md (vega: one card in the inbox; fixed: D+ steps).
    - polaris_lesson_done { subject_dir, lesson_dir, score?, hub? } to record completion (vega: the module's self-check questions become cards; fixed: D+ steps).
    - polaris_review_due { subject_dir, date?, hub? } to query due reviews (legacy fixed steps, plus the Vega due count under the vega engine).
    - polaris_today { subject_dir, date?, minutes?, write?, hub? } to generate 60m/30m session plan & dynamic goal for the learning hub.

Rules:
- Evidence first: every factual bullet points to facts; every fact points to a source + locator (page [p. N], timestamp [mm:ss], section, lines).
- Course-material facts: use Rigel's search_material [ref] and locator (e.g. "D3#12 · slide 7") as the fact locator.
- Labels: [Khóa học] (learner source of truth), [Mở rộng] (extensions), (chưa xác minh) (unverified). Numbers and dates must be cross-checked or marked unverified.
- Learner fit: learner-facing text in the learner's language (Vietnamese by default with correct diacritics); no emoji; no overclaims.
- Review gate: show top research candidates with evaluation reasons and wait for approval unless auto_add is explicitly specified.
- Do not write solution code for assignments; adhere to AGENTS.md rules.
- Never scan D: recursively; open files directly or use smart-drive MCP.

Done when:
polaris_check reports 0 errors, ROADMAP.md is rendered with all 10 standard sections, schedule and course.json are generated, and tasks are synced.`;

async function startMcp(): Promise<void> {
  const server = new McpServer({ name: "polaris", version: VERSION }, { instructions: INSTRUCTIONS });

  /* 1. polaris_guide */
  server.registerTool(
    "polaris_guide",
    {
      title: "Polaris course creation guide",
      description:
        "READ FIRST. How to build evidence-based courses: pipeline, quality gates, source policy, roadmap format, research engine, learner preferences, and rules. No arguments = overview.",
      inputSchema: {
        topic: z.enum(TOPICS).optional().describe(`One of: ${TOPICS.join(" | ")}`),
        hub: z.string().optional().describe("Learning hub root directory (only used by topic 'learner' to show the review engine in force)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ topic, hub }) => safe(async () => text(await guideText(topic, hub))),
  );

  /* 2. polaris_profile */
  server.registerTool(
    "polaris_profile",
    {
      title: "Learner profile",
      description:
        "Read or update the learner profile (language, study methods, memory anchors, session lengths, visual taste, hard commitments, review engine). method.reviewEngine is 'vega' (Vega FSRS schedules reviews through the inbox) or 'fixed' (Polaris D+ steps); null removes the override. Unset = vega when <hub>/.vega/ exists, else fixed. The output ends with the engine in force.",
      inputSchema: {
        action: z.enum(["get", "update"]).default("get"),
        patch: z.record(z.string(), z.unknown()).optional().describe("Fields to update when action is 'update', e.g. {\"method\": {\"reviewEngine\": \"fixed\"}}"),
        hub: z.string().optional().describe("Learning hub root directory (default: POLARIS_HUB or D:/02_Learning_Knowledge)"),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ action, patch, hub }) =>
      safe(async () => {
        if (action === "update") {
          if (!patch || Object.keys(patch).length === 0) {
            return text("Missing patch data for profile update.", true);
          }
          const updated = await updateProfile(patch, hub);
          const engineInfo = await resolveReviewEngine(hub);
          return text(`Profile updated:\n${JSON.stringify(updated, null, 2)}\n\n${describeReviewEngine(engineInfo)}`);
        }
        const profile = await getProfile(hub);
        const engineInfo = await resolveReviewEngine(hub);
        return text(`Learner Profile:\n${JSON.stringify(profile, null, 2)}\n\n${describeReviewEngine(engineInfo)}`);
      }),
  );

  /* 3. polaris_start */
  server.registerTool(
    "polaris_start",
    {
      title: "Start a course workspace",
      description:
        "Initialize or update the course brief in `<subject_dir>/polaris/brief.json` and set up git-ignored captures and cache. Returns validated brief and next steps.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        brief: z.union([z.record(z.string(), z.unknown()), z.string()]).describe(
          'Brief JSON: {"subject", "slug"?, "goal", "outcomes": [{"id", "text", "check"}], "start", "hoursPerWeek", "sourcesOfTruth": [...], "deadline"?, "roadmapPath"? (render the roadmap elsewhere so a learner\'s own ROADMAP.md is never overwritten)}',
        ),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, brief }) =>
      safe(async () => {
        const { brief: saved, paths, issues } = await initSubject(subject_dir, brief);
        const lines = [
          `Initialized subject workspace for "${saved.subject}" in ${paths.dir}`,
          `Brief saved: ${paths.briefJson}`,
          `Captures directory: ${paths.capturesDir}`,
          "",
          `Outcomes defined (${saved.outcomes.length}):`,
          ...saved.outcomes.map((o) => `  - [${o.id}] ${o.text} (Check: ${o.check})`),
        ];
        if (issues.length) {
          lines.push("", "Quality gate notes:", ...issues.map((i) => `  - ${i}`));
        }
        lines.push(
          "",
          "Next step: Discover materials with polaris_find or polaris_research, register sources with polaris_source_add, then extract facts with polaris_fact_add.",
        );
        return text(lines.join("\n"));
      }),
  );

  /* 4. polaris_find */
  server.registerTool(
    "polaris_find",
    {
      title: "Find research and learning material",
      description:
        "Discover learning material across keyless providers (openalex, arxiv, semanticscholar, crossref, wikipedia, github, youtube, brave). Returns ranked results with scores, reasons, and open-access links without modifying subject registry.",
      inputSchema: {
        query: z.string().min(1).describe("Search query string"),
        providers: z.array(z.enum(RESEARCH_PROVIDERS)).optional().describe("Specific providers to query"),
        limit: z.number().int().min(1).max(50).default(10).optional().describe("Max number of results to return"),
        year_from: z.number().int().min(1900).max(2030).optional().describe("Filter publications from this year onwards"),
        lang: z.string().optional().describe("Language preference (e.g. 'vi' or 'en')"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, providers, limit, year_from, lang }) =>
      safe(async () => {
        const results = await findResearch(query, { providers, limit, year_from, lang });
        if (results.length === 0) {
          return text(`No research results found for query: "${query}"`);
        }
        const lines = [
          `Found ${results.length} research result(s) for "${query}":`,
          "",
          ...results.map((r) => {
            const oa = r.oaUrl || r.provider === "arxiv" ? "[OA Full-Text]" : "";
            const yr = r.year ? `(${r.year})` : "";
            const cit = typeof r.citations === "number" ? `[${r.citations.toLocaleString()} cites/views]` : "";
            const reasons = r.reasons && r.reasons.length > 0 ? ` -> Reasons: ${r.reasons.slice(0, 2).join("; ")}` : "";
            return `[#${r.rank}] (${r.provider}/${r.kind}) "${r.title}" ${yr} ${cit} ${oa} - Score: ${r.score}/100\n  Link: ${r.url}${reasons}`;
          }),
        ];
        return text(lines.join("\n"));
      }),
  );

  /* 5. polaris_research */
  server.registerTool(
    "polaris_research",
    {
      title: "Run multi-query research investigation",
      description:
        "Execute a multi-query research hunt across providers with rate limits, 24h caching in polaris cache directory, de-duplication, and ranking. Generates shortlist file polaris/research/<yyyy-mm-dd>-<slug>.md. Optionally auto-adds and captures top N sources.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        module: z.string().optional().describe("Target module ID e.g. 'M1'"),
        queries: z.array(z.string().min(1)).min(1).describe("List of search queries to execute"),
        providers: z.array(z.enum(RESEARCH_PROVIDERS)).optional().describe("Providers to query"),
        per_provider: z.number().int().min(1).max(30).default(5).optional().describe("Max items to fetch per provider per query"),
        year_from: z.number().int().min(1900).max(2030).optional().describe("Filter publications from this year onwards"),
        auto_add: z.number().int().min(0).max(20).default(0).optional().describe("Auto-add top N items to sources.json and capture them"),
        lang: z.string().optional().describe("Language preference (e.g. 'vi' or 'en')"),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ subject_dir, module: mod, queries, providers, per_provider, year_from, auto_add, lang }) =>
      safe(async () => {
        const res = await runResearch(subject_dir, {
          module: mod,
          queries,
          providers,
          per_provider,
          year_from,
          auto_add,
          lang,
        });

        const lines = [
          `Research investigation complete for ${queries.length} query(s).`,
          `Shortlist saved: ${res.shortlistPath}`,
          `Total discovered & ranked items: ${res.items.length}`,
          "",
          "Top Candidates (Review Gate):",
          ...res.items.slice(0, 10).map((it) => {
            const yr = it.year ? `(${it.year})` : "";
            const cit = typeof it.citations === "number" ? `[${it.citations.toLocaleString()} cites]` : "";
            const oa = it.oaUrl || it.provider === "arxiv" ? "[OA]" : "";
            const reasons = it.reasons ? ` - ${it.reasons.slice(0, 2).join("; ")}` : "";
            return `  ${it.rank}. [Score ${it.score}] (${it.kind}) "${it.title}" ${yr} ${cit} ${oa}\n     Link: ${it.url}${reasons}`;
          }),
        ];

        if (res.autoAdded.length > 0) {
          lines.push(
            "",
            `Auto-added and captured ${res.autoAdded.length} source(s):`,
            ...res.autoAdded.map((s) => `  - [${s.id}] "${s.title}" [${s.label}] (Quality: ${s.quality.score}/5)`),
          );
        }

        if (res.autoErrors.length > 0) {
          lines.push("", "Auto-add warnings/errors:", ...res.autoErrors.map((e) => `  - ${e}`));
        }

        if (res.legacyCacheDetected) {
          lines.push(
            "",
            `Storage notice: Legacy cache folder detected at "${res.legacyCachePath}". Polaris now stores regenerable API cache in "${subjectPaths(subject_dir).cacheDir}". The legacy folder is no longer used and can safely be deleted.`,
          );
        }

        if (!auto_add || auto_add === 0) {
          lines.push(
            "",
            "Review Gate: Review the top candidates above. Use polaris_source_add to register approved items, or call polaris_research with auto_add > 0.",
          );
        }

        return text(lines.join("\n"));
      }),
  );

  /* 6. polaris_source_add */
  server.registerTool(
    "polaris_source_add",
    {
      title: "Add and capture sources",
      description:
        "Register sources (web URLs, arXiv IDs, local files) in `sources.json` and capture clean text into `captures/<id>.md`. De-duplicates automatically.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        sources: z
          .array(
            z.object({
              id: z.string().optional().describe("Source ID (e.g. S1; auto-assigned if omitted)"),
              kind: z.enum(["local", "web", "paper", "video", "book", "course", "notebooklm", "deeptutor"]).optional(),
              title: z.string().optional(),
              author: z.string().optional(),
              date: z.string().optional(),
              url: z.string().optional(),
              oaUrl: z.string().optional().describe("Open-access URL when primary publisher URL is paywalled or bot-walled"),
              path: z.string().optional(),
              label: z.enum(["course", "extension", "unverified"]).default("course"),
              quality: z.object({ score: z.number().int().min(1).max(5), why: z.string() }).optional(),
              notes: z.string().optional(),
            }),
          )
          .min(1)
          .describe("Array of sources to add and capture"),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ subject_dir, sources }) =>
      safe(async () => {
        const res = await addSources(subject_dir, sources);
        const lines = [
          `Processed ${sources.length} source(s): ${res.added.length} added, ${res.existing.length} already existed.`,
        ];
        if (res.previews.length) {
          lines.push("", "Captures & Previews:", ...res.previews.map((p) => `  - ${p}`));
        }
        if (res.errors.length) {
          lines.push("", "Errors:", ...res.errors.map((e) => `  - ${e}`));
        }
        lines.push("", "Next: Extract verified claims using polaris_fact_add.");
        return text(lines.join("\n"), res.errors.length > 0 && res.added.length === 0);
      }),
  );

  /* 7. polaris_capture */
  server.registerTool(
    "polaris_capture",
    {
      title: "Capture source full-text content",
      description:
        "Capture full text for registered sources (open-access PDF via pdftotext with page markers, YouTube transcripts via yt-dlp with timestamps, web articles via built-in extractor, Wikipedia extracts) into `captures/<id>.md`. Capped at 400 KB.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        ids: z.array(z.string().min(1)).optional().describe("Specific source IDs to capture (e.g. ['S1', 'S2']). If omitted, captures all uncaptured sources."),
        full: z.boolean().default(true).optional().describe("Attempt full-text extraction for PDFs and videos"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, ids, full }) =>
      safe(async () => {
        const res = await captureSources(subject_dir, ids, full ?? true);
        const lines = [`Processed capture for ${res.captured.length} source(s).`];
        if (res.captured.length > 0) {
          lines.push("", "Captures:", ...res.captured.map((c) => `  - [${c.id}] ${c.title} (${c.preview.slice(0, 100)}...)`));
        }
        if (res.errors.length > 0) {
          lines.push("", "Errors:", ...res.errors.map((e) => `  - ${e}`));
        }
        return text(lines.join("\n"), res.errors.length > 0 && res.captured.length === 0);
      }),
  );

  /* 8. polaris_sources */
  server.registerTool(
    "polaris_sources",
    {
      title: "List or update sources",
      description: "Query, filter, or update sources in the source registry.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        filter: z
          .object({
            kind: z.enum(["local", "web", "paper", "video", "book", "course", "notebooklm", "deeptutor"]).optional(),
            label: z.enum(["course", "extension", "unverified"]).optional(),
            q: z.string().optional().describe("Search query in title, author, or notes"),
          })
          .optional(),
        update: z
          .array(
            z.object({
              id: z.string().min(1),
              set: z.record(z.string(), z.unknown()),
            }),
          )
          .optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ subject_dir, filter, update }) =>
      safe(async () => {
        if (update?.length) {
          const res = await updateSources(subject_dir, update);
          return text(
            `Updated ${res.updated.length} source(s).${res.errors.length ? `\nErrors:\n${res.errors.map((e) => `  - ${e}`).join("\n")}` : ""}`,
            res.errors.length > 0,
          );
        }
        const list = await listSources(subject_dir, filter);
        return text(`Sources (${list.length}):\n${JSON.stringify(list, null, 2)}`);
      }),
  );

  /* 9. polaris_fact_add */
  server.registerTool(
    "polaris_fact_add",
    {
      title: "Add verified facts",
      description:
        "Record discrete factual claims in `facts.json` pointing to a source ID and locator (e.g. timestamp [mm:ss], page [p. N], section, line numbers).",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        facts: z
          .array(
            z.object({
              id: z.string().optional().describe("Fact ID (e.g. F1; auto-assigned if omitted)"),
              claim: z.string().min(1).describe("Claim statement in learner language"),
              source: z.string().min(1).describe("Source ID (e.g. S1)"),
              locator: z.string().min(1).describe("Locator in source e.g. '02:13', '[p. 4]', 'Sec. 2.1', 'lines 12-25'"),
              label: z.enum(["course", "extension", "unverified"]).optional(),
              modules: z.array(z.string().min(1)).min(1).describe("Target module IDs e.g. ['M1']"),
              crossCheck: z.array(z.string().min(1)).optional().describe("Cross checking source IDs for numbers/dates"),
            }),
          )
          .min(1)
          .describe("Array of facts to add"),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ subject_dir, facts }) =>
      safe(async () => {
        const res = await addFacts(subject_dir, facts);
        const lines = [`Added ${res.added.length} fact(s).`];
        res.added.forEach((f) => {
          lines.push(`  - [${f.id}] (${f.source} @ ${f.locator}) ${f.claim.slice(0, 80)}...`);
        });
        if (res.errors.length) {
          lines.push("", "Errors:", ...res.errors.map((e) => `  - ${e}`));
        }
        return text(lines.join("\n"), res.errors.length > 0 && res.added.length === 0);
      }),
  );

  /* 10. polaris_facts */
  server.registerTool(
    "polaris_facts",
    {
      title: "Query facts",
      description: "Query and filter facts by search term, target module ID, or source ID.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        query: z.string().optional().describe("Search term in claim or locator"),
        module: z.string().optional().describe("Filter by module ID e.g. 'M1'"),
        source: z.string().optional().describe("Filter by source ID e.g. 'S1'"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ subject_dir, query, module: mod, source }) =>
      safe(async () => {
        const facts = await listFacts(subject_dir, { query, module: mod, source });
        return text(`Facts (${facts.length}):\n${JSON.stringify(facts, null, 2)}`);
      }),
  );

  /* 11. polaris_roadmap_save */
  server.registerTool(
    "polaris_roadmap_save",
    {
      title: "Save and render roadmap",
      description:
        "Validate roadmap against quality gates, save `roadmap.json`, and render gold-standard `ROADMAP.md` in Vietnamese. Returns report.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        roadmap: z.union([z.record(z.string(), z.unknown()), z.string()]).describe("Roadmap JSON or string"),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, roadmap }) =>
      safe(async () => {
        const res = await saveRoadmap(subject_dir, roadmap);
        const rep = res.checkReport;
        const lines = [
          rep.ok ? `Roadmap saved and rendered to ${res.renderedPath}` : `Roadmap saved with quality issues to ${res.renderedPath}`,
          rep.summary,
          "",
          `Stats: ${rep.stats.modulesCount} modules, ${rep.stats.totalHours} total hours, ${rep.stats.factsCount} facts, ${rep.stats.sourcesCount} sources.`,
        ];
        if (rep.errors.length) {
          lines.push("", "Quality Gate Errors:", ...rep.errors.map((e) => `  - [${e.location}] ${e.message} -> Fix: ${e.fix}`));
        }
        if (rep.warnings.length) {
          lines.push("", "Quality Gate Warnings:", ...rep.warnings.map((w) => `  - [${w.location}] ${w.message} -> Fix: ${w.fix}`));
        }
        return text(lines.join("\n"), !rep.ok);
      }),
  );

  /* 12. polaris_check */
  server.registerTool(
    "polaris_check",
    {
      title: "Check quality gates",
      description:
        "Run the complete quality gate audit across brief, sources, facts, and roadmap. Returns all errors, warnings, and fixes.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ subject_dir }) =>
      safe(async () => {
        const brief = await readBrief(subject_dir);
        const sources = await readSources(subject_dir);
        const facts = await readFacts(subject_dir);
        const roadmap = await readRoadmap(subject_dir);

        const rep = checkQualityGates({ brief, sources, facts, roadmap });
        const lines = [
          `Quality Gate Audit for ${resolve(subject_dir)}:`,
          rep.summary,
          "",
          `Stats: ${rep.stats.briefOutcomes} brief outcomes, ${rep.stats.sourcesCount} sources, ${rep.stats.factsCount} facts, ${rep.stats.modulesCount} modules (${rep.stats.totalHours} hours).`,
        ];
        if (rep.errors.length) {
          lines.push("", "ERRORS (must fix):", ...rep.errors.map((e) => `  - [${e.location}] ${e.message}\n    Fix: ${e.fix}`));
        }
        if (rep.warnings.length) {
          lines.push("", "WARNINGS:", ...rep.warnings.map((w) => `  - [${w.location}] ${w.message}\n    Fix: ${w.fix}`));
        }
        return text(lines.join("\n"), !rep.ok);
      }),
  );

  /* 13. polaris_schedule */
  server.registerTool(
    "polaris_schedule",
    {
      title: "Schedule course sessions",
      description:
        "Deterministically fit module study hours into learner weekly slots from start date, capped at the brief's hoursPerWeek (or max_weekly_minutes) and optionally limited to some days, skipping blackouts and hub P0 deadlines (day of & day before), inserting interleaved reviews every N weeks. Writes polaris/schedule.json and updates ROADMAP.md weekly table.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "start must be YYYY-MM-DD").optional().describe("Start date (defaults to brief.start)"),
        until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "until must be YYYY-MM-DD").optional().describe("Latest end date"),
        interleave_every: z.number().int().min(1).default(4).optional().describe("Interleaved review interval in weeks (default: 4)"),
        hub: z.string().optional().describe("Hub path for reading P0 deadlines (defaults to POLARIS_HUB)"),
        days: z
          .array(z.enum(STUDY_DAYS))
          .optional()
          .describe("Only use profile slots on these days, e.g. [\"Wed\", \"Sat\"], when several subjects share the learner's week"),
        max_weekly_minutes: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Weekly budget for this subject in minutes (default: brief.hoursPerWeek * 60; 0 = no cap)"),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, start, until, interleave_every, hub, days, max_weekly_minutes }) =>
      safe(async () => {
        const res = await buildSchedule({
          subject_dir,
          start,
          until,
          interleave_every,
          hub,
          days,
          max_weekly_minutes,
        });
        return text(res.summary);
      }),
  );

  /* 14. polaris_export_course */
  server.registerTool(
    "polaris_export_course",
    {
      title: "Export course to Aurora Slides",
      description:
        "Generate Aurora Slides course.json and lesson outline skeletons in polaris/lessons/<dir>.outline.md (specifying real Aurora slide types, quoting code via file+lines, and tracing Python with Mira). Automatically splits long modules (> 2.5h) into a/b lessons, rotates visual themes, assigns Phosphor icons, and preserves existing customizations idempotently.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        course_dir: z.string().optional().describe("Target Aurora course directory (defaults to <subject>/05_Slides/<slug>)"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, course_dir }) =>
      safe(async () => {
        const res = await exportCourse({ subject_dir, course_dir });
        return text(res.summary);
      }),
  );

  /* 15. polaris_tasks_sync */
  server.registerTool(
    "polaris_tasks_sync",
    {
      title: "Sync tasks to learning hub",
      description:
        "Append scheduled lesson tasks and module checkpoints under ## Polaris in <subject>/TASKS.md in exact hub format (- [ ] [Deadline: YYYY-MM-DD 23:59] [Priority: P2] ...). Preserves line endings and prevents duplicates.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir }) =>
      safe(async () => {
        const res = await syncTasks(subject_dir);
        return text(res.summary);
      }),
  );

  /* 16. polaris_errorlog_add */
  server.registerTool(
    "polaris_errorlog_add",
    {
      title: "Add error log entry ('Sổ lỗi')",
      description:
        "Record a runtime predict-vs-run gap in polaris/errorlog.md ('Sổ lỗi'). Review engine vega (default when <hub>/.vega/ exists): the entry's review line points at a Vega card and one card goes to the Vega inbox <hub>/.vega/inbox/ (FSRS schedules it; nothing is added to reviews.json); next vega_sync, then vega_session. Engine fixed: schedules D+1, D+3, D+7, D+16, D+35 reviews in polaris/reviews.json.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        entry: z.object({
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").optional(),
          module: z.string().optional().describe("Module ID e.g. M1"),
          lesson: z.string().optional().describe("Lesson dir e.g. 01-vong-lap-agent"),
          prediction: z.string().optional().describe("Initial prediction before running"),
          result: z.string().optional().describe("Actual runtime result / symptom"),
          why: z.string().min(1).describe("Root cause of the error"),
          fix: z.string().min(1).describe("Fix and general rule learned"),
          source: z.string().optional().describe("Reference or source ID"),
        }),
        hub: z.string().optional().describe("Learning hub root directory (default: POLARIS_HUB); decides the review engine and where the Vega inbox lives"),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ subject_dir, entry, hub }) =>
      safe(async () => {
        const res = await addErrorLogEntry(subject_dir, entry, hub);
        return text(res.summary);
      }),
  );

  /* 17. polaris_lesson_done */
  server.registerTool(
    "polaris_lesson_done",
    {
      title: "Mark lesson completed",
      description:
        "Record lesson completion. Review engine vega (default when <hub>/.vega/ exists): the lesson's module self-check questions (roadmap selfCheck {q, answer}) go to the Vega inbox as cards, nothing is added to reviews.json, and no card is written when the module has no self-check items; next vega_sync, then vega_session. Engine fixed: records the lesson in polaris/reviews.json and schedules D+1, D+3, D+7, D+16, D+35 reviews.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        lesson_dir: z.string().min(1).describe("Lesson folder name e.g. '01-vong-lap-agent'"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").optional().describe("Completion date (default today)"),
        score: z.union([z.number(), z.string()]).optional().describe("Quiz score or assessment result"),
        hub: z.string().optional().describe("Learning hub root directory (default: POLARIS_HUB); decides the review engine and where the Vega inbox lives"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, lesson_dir, date, score, hub }) =>
      safe(async () => {
        const res = await markLessonDone(subject_dir, lesson_dir, date, score, hub);
        return text(res.summary);
      }),
  );

  /* 18. polaris_review_due */
  server.registerTool(
    "polaris_review_due",
    {
      title: "Query due reviews",
      description:
        "List the legacy fixed review steps (polaris/reviews.json) due on or before target date, sorted oldest first, with concise review advice. Under the vega review engine it adds one line with the Vega due count (read-only from <hub>/.vega/cards.json) and the next step vega_sync, rồi vega_session.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").optional().describe("Target query date (default today)"),
        hub: z.string().optional().describe("Learning hub root directory (default: POLARIS_HUB); decides the review engine and where cards.json is read"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ subject_dir, date, hub }) =>
      safe(async () => {
        const res = await getReviewDueReport(subject_dir, date, hub);
        return text(res.summary);
      }),
  );

  /* 19. polaris_progress_sync */
  server.registerTool(
    "polaris_progress_sync",
    {
      title: "Sync Aurora Slides learning progress",
      description:
        "Read Aurora Slides interactive learning events from `<course_dir>/progress.jsonl` or exported file, map lessons to modules, and add error log entries for wrong quizzes, predict gaps, and missed palace stations. Review engine vega (default when <hub>/.vega/ exists): one inbox file for the whole sync carries a Vega card per new entry plus the self-check cards of newly completed lessons (nothing is added to reviews.json); next vega_sync, then vega_session. Engine fixed: schedules D+1, D+3, D+7, D+16, D+35 reviews. Idempotent.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        course_dir: z.string().optional().describe("Target Aurora course directory (defaults to course-map.json or <subject>/05_Slides/<slug>)"),
        file: z.string().optional().describe("Explicit progress JSONL file path (e.g. aurora-progress-<slug>.jsonl)"),
        hub: z.string().optional().describe("Learning hub root directory (default: POLARIS_HUB); decides the review engine and where the Vega inbox lives"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, course_dir, file, hub }) =>
      safe(async () => {
        const res = await syncProgress({ subject_dir, course_dir, file, hub });
        return text(res.summary);
      }),
  );

  /* 20. polaris_today */
  server.registerTool(
    "polaris_today",
    {
      title: "Generate daily session plan and dynamic goal",
      description:
        "Generate a 60- or 30-minute session plan following learner session recipe: due spaced reviews (legacy fixed steps, plus the Vega FSRS card load read-only from <hub>/.vega/cards.json with the next step vega_sync, rồi vega_session), next uncompleted lesson from schedule with Aurora slide & outline paths, and practice tier with Definition of Done (DoD). When write: true, updates or inserts ## Today's Dynamic Goal block in <hub>/ACTIVE_LEARNING.md.",
      inputSchema: {
        subject_dir: z.string().min(1).describe("Subject directory path"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").optional().describe("Session date (defaults to today)"),
        minutes: z.number().int().min(15).max(180).optional().describe("Session minutes (30 or 60; defaults to schedule or profile slot)"),
        write: z.boolean().default(false).optional().describe("Write or replace ## Today's Dynamic Goal in ACTIVE_LEARNING.md (default false)"),
        hub: z.string().optional().describe("Learning hub root directory"),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ subject_dir, date, minutes, write, hub }) =>
      safe(async () => {
        const res = await getTodayPlan({ subject_dir, date, minutes, write, hub });
        return text(res.summary);
      }),
  );

  /* ───────── Prompts ───────── */

  server.registerPrompt(
    "new_course",
    {
      title: "Learn a subject from zero",
      description:
        "End-to-end workflow to learn any subject from zero: deadline and load check, short interview, evidence-based roadmap with quality gates, schedule against the real week, Aurora lessons, Orion labs, Vega reviews and the Sirius daily loop",
      argsSchema: {
        subject: z.string().describe("Course subject name"),
        goal: z.string().optional().describe("Core goal of the learner"),
        hours_per_week: z.string().optional().describe("Target hours per week"),
        sources: z.string().optional().describe("Known primary sources of truth"),
        level: z.string().optional().describe("Current level, e.g. 'never used it', 'used it', 'can build with it'"),
        deadline: z.string().optional().describe("Target date YYYY-MM-DD, if any"),
      },
    },
    ({ subject, goal, hours_per_week, sources, level, deadline }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Build a personal study course for subject: "${subject}", from the learner's current level to the goal.`,
              `Goal: ${goal ?? "(ask the learner)"}`,
              `Current level: ${level ?? "(ask the learner)"}`,
              `Study time: ${hours_per_week ? `${hours_per_week} hours per week` : "(ask the learner for the real weekly hours)"}`,
              `Deadline: ${deadline ?? "none given"}`,
              `Sources of truth: ${sources ?? "local course material first, then researched primary sources"}`,
              "",
              "Read polaris_guide { topic: 'start' } and follow it step by step:",
              "1. sirius_deadlines first; warn about overdue and near deadlines. Check the hub's active subjects and real weekly budget; if the week is full, offer to park a subject, attach this topic as a module, or start later.",
              "2. Ask only the missing facts above in one round (at most four questions). Read polaris_profile for methods and slots.",
              "3. polaris_start with measurable outcome checks; search local material first with SmartDrive.",
              "4. polaris_research, show the shortlist and wait for approval (unless told to go ahead), polaris_source_add, polaris_capture { full: true }.",
              "5. polaris_fact_add with real locators; quantities need crossCheck or the unverified label.",
              "6. polaris_roadmap_save (selfCheck levels: remember | explain | predict | apply; no absolute claims), then polaris_check until 0 errors.",
              "7. polaris_schedule against the real week (it caps each week at hoursPerWeek; pass days when other subjects own some slots), then polaris_tasks_sync, then add the subject to the hub board.",
              "8. For the first lesson: polaris_export_course, an Aurora deck, an Orion lab for the practice tiers (TODO skeletons only), Mira traces for code.",
              "9. Explain the review loop (Vega) and the daily loop (Sirius), then tell the learner the first session: date, minutes, first concrete action.",
              "Never write the learner's solutions; learner-facing text in the learner's language.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "research",
    {
      title: "Research sources and facts for a module",
      description: "Discover and verify primary sources and facts for one module",
      argsSchema: {
        subject_dir: z.string().describe("Subject directory path"),
        module_id: z.string().describe("Module ID e.g. M1"),
        topic: z.string().describe("Topic to research"),
      },
    },
    ({ subject_dir, module_id, topic }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Research verified sources and facts for Module ${module_id} (${topic}) in course at ${subject_dir}.`,
              "",
              "1. Discover candidates using polaris_research with targeted queries across keyless providers (openalex, arxiv, semanticscholar, crossref, wikipedia, youtube, github).",
              "2. Review the generated shortlist in polaris/research/ with top candidates, scores, and evaluation reasons (Review Gate).",
              "3. Register approved primary sources with polaris_source_add (or auto_add) and verify full-text captures in captures/<id>.md with polaris_capture.",
              "4. Extract discrete factual claims with polaris_fact_add with precise locators (timestamp [mm:ss], page [p. N], section, lines).",
              "5. Cross-check numerical/date claims or mark them unverified.",
              "6. Check that facts are tagged for module " + module_id + ".",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "next_lesson",
    {
      title: "Build and study the next scheduled lesson deck",
      description: "Sync progress, plan today's session, pick the next scheduled lesson, refresh outline, build slide deck with Aurora, audit, and sync tasks",
      argsSchema: {
        subject_dir: z.string().describe("Subject directory path"),
        lesson_dir: z.string().optional().describe("Specific lesson folder e.g. '01-vong-lap-agent' (defaults to next due)"),
      },
    },
    ({ subject_dir, lesson_dir }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Build and verify the next lesson deck for course at ${subject_dir}${lesson_dir ? ` (target: ${lesson_dir})` : ""}.`,
              "",
              "1. Run polaris_progress_sync to ingest recent Aurora progress events, update Sổ lỗi, and schedule spaced reviews.",
              "2. Run polaris_today to get today's session plan (due reviews, next lesson, practice tier, and Definition of Done).",
              "3. Inspect polaris/course-map.json and polaris/lessons/ to find the target lesson outline skeleton.",
              "4. Follow the lesson outline skeleton: Title, Theory, Anchors (Memory palace & visual anchors), Notebook page (4-8 lines), Predict-then-run practice (easy -> hard), Quiz (with distractors from misconceptions), Recall walk, and Summary. For Python the course ships, quote it with a `code` slide (`file` + `lines`) and then run it for real with Mira (mira_record -> mira_build) to get a `trace` slide right after; use `predict` only for output Mira cannot trace.",
              "5. Build the deck in <course_dir>/<lesson_dir>/deck.json using Aurora Slides tools, strictly adhering to Aurora accuracy rules and citing facts in `source`.",
              "6. Run aurora_audit to verify slide length, typography, and contrast.",
              "7. Run polaris_tasks_sync to keep tasks synchronized.",
              "8. When the learner finishes studying the deck, call polaris_progress_sync or polaris_lesson_done to hand retention reviews to the review engine (vega: cards go to the Vega inbox, then vega_sync and vega_session; fixed: D+ steps in reviews.json).",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "review",
    {
      title: "Spaced review and active recall session",
      description: "Run progress sync, list due reviews, and guide an active recall session for error log items and completed lessons",
      argsSchema: {
        subject_dir: z.string().describe("Subject directory path"),
        date: z.string().optional().describe("Target review date (default today)"),
      },
    },
    ({ subject_dir, date }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Conduct an active spaced repetition review session for course at ${subject_dir}${date ? ` on date ${date}` : ""}.`,
              "",
              "1. Run polaris_progress_sync to ensure all latest Aurora interactive learning events are synchronized.",
              "2. Run polaris_review_due to list the legacy fixed review steps due today (and, under the vega engine, the Vega due count).",
              "3. If the review engine is vega (polaris_review_due shows the Vega line), run vega_sync and then vega_session (Vega MCP): the learner re-solves each card before seeing the answer. Otherwise guide a 5-10 minute active recall session with the learner:",
              "   - For Sổ lỗi (error log) entries: Present the symptom and initial prediction without showing the fix; ask the learner to explain the root cause and the rule learned.",
              "   - For Lesson reviews: Walk through the memory palace stations, review the 4-8 line notebook summary, and ask 2-3 retrieval questions.",
              "4. If any errors or prediction gaps occur during review, record them using polaris_errorlog_add.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/* ───────── CLI ───────── */

const HELP = `Polaris MCP ${VERSION}
Evidence-based personal study course builder.

Usage: node polaris.mjs [command] [options]

  (no command) | mcp            run the MCP server on stdio
  check <subject_dir>           run quality gates audit
  render <subject_dir>          re-render ROADMAP.md from polaris/roadmap.json
  schedule <subject_dir>        generate schedule and update ROADMAP.md weekly table
  export <subject_dir>          export Aurora course.json and lesson outlines
  tasks <subject_dir>           sync tasks to <subject_dir>/TASKS.md
  progress <subject_dir> [dir]  sync Aurora progress.jsonl events to Sổ lỗi & reviews
  today <subject_dir> [date]    print daily session plan & Today's Dynamic Goal
  guide [topic]                 view guide documentation
  version | --version           print version
  help | --help                 print this help`;

async function cli(args: string[]): Promise<number> {
  const cmd = args[0] || "mcp";
  const target = args[1];

  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;

    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;

    case "guide":
      console.log(await guideText(target));
      return 0;

    case "progress": {
      if (!target) {
        console.error("Usage: polaris progress <subject_dir> [course_dir]");
        return 1;
      }
      const dir = resolve(target);
      const res = await syncProgress({ subject_dir: dir, course_dir: args[2] });
      console.log(res.summary);
      return 0;
    }

    case "today": {
      if (!target) {
        console.error("Usage: polaris today <subject_dir> [date]");
        return 1;
      }
      const dir = resolve(target);
      const res = await getTodayPlan({ subject_dir: dir, date: args[2] });
      console.log(res.summary);
      return 0;
    }

    case "check": {
      if (!target) {
        console.error("Usage: polaris check <subject_dir>");
        return 1;
      }
      const dir = resolve(target);
      const brief = await readBrief(dir);
      const sources = await readSources(dir);
      const facts = await readFacts(dir);
      const roadmap = await readRoadmap(dir);

      const rep = checkQualityGates({ brief, sources, facts, roadmap });
      console.log(`Quality Gate Audit for ${dir}:`);
      console.log(rep.summary);
      console.log(
        `Stats: ${rep.stats.briefOutcomes} brief outcomes, ${rep.stats.sourcesCount} sources, ${rep.stats.factsCount} facts, ${rep.stats.modulesCount} modules (${rep.stats.totalHours} hours).`,
      );
      if (rep.errors.length) {
        console.log("\nERRORS:");
        rep.errors.forEach((e) => console.log(`  - [${e.location}] ${e.message}\n    Fix: ${e.fix}`));
      }
      if (rep.warnings.length) {
        console.log("\nWARNINGS:");
        rep.warnings.forEach((w) => console.log(`  - [${w.location}] ${w.message}\n    Fix: ${w.fix}`));
      }
      return rep.ok ? 0 : 1;
    }

    case "render": {
      if (!target) {
        console.error("Usage: polaris render <subject_dir>");
        return 1;
      }
      const dir = resolve(target);
      const p = subjectPaths(dir);
      const roadmap = await readRoadmap(dir);
      if (!roadmap) {
        console.error(`No roadmap.json found in ${p.polarisDir}. Run polaris_roadmap_save first.`);
        return 1;
      }
      const brief = await readBrief(dir);
      const sources = await readSources(dir);
      const facts = await readFacts(dir);
      const targetMd = brief?.roadmapPath ? resolve(p.dir, brief.roadmapPath) : p.defaultRoadmapMd;
      const relPath = targetMd.replace(/\\/g, "/").replace(p.dir.replace(/\\/g, "/") + "/", "");
      const md = renderRoadmapMarkdown({ roadmap, brief, sources, facts, relativePath: relPath });
      const { atomicWriteFile } = await import("./util.js");
      await atomicWriteFile(targetMd, md);
      console.log(`Rendered ROADMAP.md to ${targetMd}`);
      return 0;
    }

    case "schedule": {
      if (!target) {
        console.error("Usage: polaris schedule <subject_dir>");
        return 1;
      }
      const dir = resolve(target);
      const res = await buildSchedule({ subject_dir: dir });
      console.log(res.summary);
      return 0;
    }

    case "export": {
      if (!target) {
        console.error("Usage: polaris export <subject_dir>");
        return 1;
      }
      const dir = resolve(target);
      const res = await exportCourse({ subject_dir: dir });
      console.log(res.summary);
      return 0;
    }

    case "tasks": {
      if (!target) {
        console.error("Usage: polaris tasks <subject_dir>");
        return 1;
      }
      const dir = resolve(target);
      const res = await syncTasks(dir);
      console.log(res.summary);
      return 0;
    }

    case "mcp":
    default:
      await startMcp();
      return 0;
  }
}

// Entrypoint
import { fileURLToPath } from "node:url";
import { basename } from "node:path";

const isMain =
  Boolean(process.argv[1]) &&
  (resolve(process.argv[1]!) === fileURLToPath(import.meta.url) ||
    basename(process.argv[1]!).startsWith("polaris"));

if (isMain) {
  const isCli = process.argv.length > 2 && !["mcp"].includes(process.argv[2]!);
  if (isCli) {
    cli(process.argv.slice(2))
      .then((code) => {
        if (code !== 0) process.exit(code);
      })
      .catch((err) => {
        console.error(errMsg(err));
        process.exit(1);
      });
  } else {
    startMcp().catch((err) => {
      console.error("Failed to start Polaris MCP server:", errMsg(err));
      process.exit(1);
    });
  }
}
