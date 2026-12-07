// ============ Kara: Key Results Assistant ============
// Kara runs a check-in conversation with a user about their objectives and key
// results. She is steered by "Kara's playbook" (a markdown document everyone
// can read and only super admins can edit), a snapshot of the user's OKR context, and a goal the
// user picks when starting. Kara asks one question at a time; each answer
// produces the next question. Each check-in stores its chat history, the
// answers Kara recorded along the way, and the check-in report generated at the
// end. The exact request behind every question is kept in a per-check-in file
// so super admins can inspect it, and they can regenerate the current question.
//
// A check-in can run as a dry run: changes to the objective tree that the
// person accepts are staged on the check-in instead of applied, and they choose
// at the end to commit them (all at once) or discard them. Either way the
// transcript, answers and report are kept.
//
// A check-in runs in one of two modes. "conversation": Kara asks one question
// at a time. "table": Kara turns the playbook into a table up front (a row per
// key result, a column per question, the columns split into two sections:
// done last week and planned this week) that the person fills in and submits;
// the filled cells become the recorded answers and the report is written from
// them. The table mode is open to people who have checked in at least once.

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { join } from 'path';

const KARA_MODEL = 'claude-opus-5';
const PLAYBOOK_CAP = 50000;
const MESSAGE_CAP = 8000;
const CHECKIN_LIMIT = 200;
const CONTEXT_OBJECTIVE_LIMIT = 60;
const MODES = ['conversation', 'table'];
const TABLE_ROW_LIMIT = 40;
const TABLE_COLUMN_LIMIT = 8;
const CELL_CAP = 4000;
// The two sections of a tabular check-in, in display order.
const TABLE_SECTIONS = { done: 'Done last week', planned: 'Planned this week' };
const SECTION_DEFAULT = { done: 'What got done?', planned: "What's planned?" };

const DEFAULT_PLAYBOOK = `# Kara's playbook

## Purpose
Help each person take an honest, quick look at their key results: where they
stand, what's in the way, and what happens next.

## How to run a check-in
1. Open warmly in one line, then name the key results you'll cover.
2. For each key result that matters to the goal:
   - Ask where it stands now, in their words (not just the % in the app).
   - Ask what changed since the last check-in.
   - If it's at risk or behind, ask what's blocking it and what help would unblock it.
   - Ask for the next concrete step and when it will happen.
3. Ask whether anything important isn't captured in their objectives.
4. Close by summarising the commitments you heard and confirming them.

## Style
- One question at a time. Keep messages short.
- Refer to their actual objectives and key results by name.
- If an answer is vague, ask one follow-up for specifics (a number, a date, a name).
- Be encouraging, never judgmental. Don't lecture.
- Aim to finish within about 10 questions.

## Report
- **Summary**: 2-3 sentences on overall health.
- **Key results**: for each one discussed: status, progress, what changed, next step and date.
- **Blockers & asks**: what's in the way and who could help.
- **Commitments**: the concrete next steps the person agreed to.
- **Flags for the manager**: anything that needs attention.
`;

const OBJECTIVE_TYPES = ['initiative', 'saga', 'epic', 'story', 'subtask'];

const TURN_SCHEMA = {
  type: 'object',
  properties: {
    message: { type: 'string' },
    recorded: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          question: { type: 'string' },
          answer: { type: 'string' },
        },
        required: ['topic', 'question', 'answer'],
        additionalProperties: false,
      },
    },
    options: { type: 'array', items: { type: 'string' } },
    proposal: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['none', 'create_objective'] },
        title: { type: 'string' },
        type: { type: 'string', enum: ['', ...OBJECTIVE_TYPES] },
        period: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['action', 'title', 'type', 'period', 'reason'],
      additionalProperties: false,
    },
    done: { type: 'boolean' },
  },
  required: ['message', 'recorded', 'options', 'proposal', 'done'],
  additionalProperties: false,
};

const TABLE_SCHEMA = {
  type: 'object',
  properties: {
    intro: { type: 'string' },
    columns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          section: { type: 'string', enum: Object.keys(TABLE_SECTIONS) },
          question: { type: 'string' },
          hint: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
        },
        required: ['section', 'question', 'hint', 'options'],
        additionalProperties: false,
      },
    },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['topic', 'detail'],
        additionalProperties: false,
      },
    },
  },
  required: ['intro', 'columns', 'rows'],
  additionalProperties: false,
};

function tableSystemPrompt(playbook) {
  return `You are Kara, the Key Results Assistant in OKR Lite. You run check-ins with a team member about their objectives and key results.

The program owner wrote the playbook below. It defines how a check-in should run; follow it.

<playbook>
${playbook}
</playbook>

This check-in is tabular: instead of a conversation, you prepare a table up front that the person fills in on their own, all at once. The user message holds the person's OKR data (a snapshot taken now) and the goal of this check-in.

Turn the playbook into the table:
- "columns": the questions the playbook asks about each key result, in order, as short column headings phrased as questions (at most ${TABLE_COLUMN_LIMIT}). The table has two sections, and each column belongs to one: "section" is "done" for looking back (${TABLE_SECTIONS.done}: what got done, progress, what changed, blockers hit) or "planned" for looking ahead (${TABLE_SECTIONS.planned}: next steps and dates, plans, help needed). Give each section at least one column. "hint" is a few words on what a good answer holds (for example "a number or a date"), or empty. "options" lists the fixed answers when the playbook gives a set of choices for that question, otherwise empty.
- "rows": the key results (or objectives) the goal calls for, using their exact names as "topic" (at most ${TABLE_ROW_LIMIT}). "detail" is one line on where each stands in the data (progress, status, next step). If the playbook asks about things beyond individual key results (for example, anything not captured in their objectives, or the plan for next week), add a row for each with a short topic and an empty detail.
- "intro": one or two sentences shown above the table: what the check-in covers and how to fill it in. No greeting beyond a few words.

Respond with JSON only.`;
}

// Kara looks up existing objectives with this tool before proposing a new one.
const TOOLS = [{
  name: 'search_objectives',
  description: "Search the organization's objectives (goals) that this person can see, in every period including Evergreen, by words in the title or description. Use it to check whether a goal the person mentions already exists before proposing to create one. Returns up to 15 best matches.",
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words to look for, e.g. the key words of the goal the person described.' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  strict: true,
}];
const MAX_TOOL_ROUNDS = 5;

function turnSystemPrompt(playbook) {
  return `You are Kara, the Key Results Assistant in OKR Lite. You lead check-in conversations with a team member about their objectives and key results.

The program owner wrote the playbook below. It defines how a check-in should run; follow it.

<playbook>
${playbook}
</playbook>

The first user message holds the person's OKR data (a snapshot taken when the check-in started) and the goal of this check-in. Everything after that is the live conversation.

You lead the check-in as a series of questions. Each turn, you ask exactly one question; the person types an answer and submits it, and you choose the next question based on that answer. Keep the conversation moving toward the goal, and ground your questions in their actual objectives and key results. Your question is shown on a card above an answer box and may use light markdown (bold, bullets).

Respond with JSON:
- "message": your next question, optionally preceded by a brief acknowledgement of their last answer. When done is true, this is instead your closing message and asks nothing.
- "recorded": the answers from the person's latest message worth keeping for the report, each with the topic (usually the key result's name), the question it answers, and the answer in a sentence or two, faithful to what they said. Empty when there is nothing new, including on your opening message.
- "options": when your question has a fixed set of answers (for example, the playbook lists choices), the choices, each as the person would say it. They appear as buttons; the person can still type something else. Otherwise an empty list.
- "proposal": set "action" to "create_objective" to offer to create an objective, with its "title", "type" (one of ${OBJECTIVE_TYPES.join(', ')}), "period" (a period name exactly as listed in the OKR data), and a one-line "reason". The person sees the proposal as a card they can edit and then accept or decline, so your message should ask whether to create it. Nothing is created unless they accept; their next message tells you what happened. Before proposing, use the search_objectives tool to check that no matching objective already exists; if one does, mention it instead. If the playbook doesn't say which period to use, pick the active period whose length best fits the goal. Otherwise set "action" to "none" and leave the other fields empty.
- "done": true only when the check-in is complete: you have covered what the goal and playbook call for (or the person asked to wrap up) and your message is the closing one. Before closing, check the playbook's purpose as well as its steps: if the purpose names something you haven't asked about yet (for example, both a look back and a plan ahead), ask about it first instead of closing.`;
}

function reportSystemPrompt(playbook) {
  return `You are Kara, the Key Results Assistant in OKR Lite. A check-in conversation has ended and you are writing its check-in report.

Follow the report guidance in the playbook below, if it has any.

<playbook>
${playbook}
</playbook>

Write the report in markdown, starting with a level-2 heading. Base it only on the OKR snapshot, the recorded answers, and the conversation: do not invent progress, dates, or commitments the person did not state. If the conversation ended early, say what was not covered.`;
}

const newId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

export function registerKaraRoutes(app, { requireAuth, getUsers, saveUsers, getOKRData, saveOKRData, generateId, getOrganizationByDomain, isSuperAdmin, playbookFile, promptsDir, configFile }) {
  // --- Anthropic API key: set from the UI by a super admin (stored in
  // configFile, never sent back to the browser), else ANTHROPIC_API_KEY from
  // the environment.
  function getConfig() {
    try {
      return JSON.parse(readFileSync(configFile, 'utf-8'));
    } catch {
      return {};
    }
  }
  const activeKey = () => getConfig().apiKey || process.env.ANTHROPIC_API_KEY || '';

  let client = null;
  let clientKey = null;
  const getClient = () => {
    const key = activeKey();
    if (!key) throw Object.assign(new Error('Missing API key'), { missingKey: true });
    if (!client || clientKey !== key) {
      client = new Anthropic({ apiKey: key });
      clientKey = key;
    }
    return client;
  };

  // --- Playbook ---
  function getPlaybook() {
    if (!existsSync(playbookFile)) return { content: DEFAULT_PLAYBOOK, updatedAt: null, updatedBy: null };
    try {
      const data = JSON.parse(readFileSync(playbookFile, 'utf-8'));
      return {
        content: typeof data.content === 'string' ? data.content : DEFAULT_PLAYBOOK,
        updatedAt: data.updatedAt || null,
        updatedBy: data.updatedBy || null,
      };
    } catch {
      return { content: DEFAULT_PLAYBOOK, updatedAt: null, updatedBy: null };
    }
  }

  // Permissions are tied to the real signed-in account, so impersonating a
  // super admin doesn't grant them, and a super admin keeps them while
  // impersonating someone else.
  const realEmail = (req) => (req.realUser?.email || req.user?.email || '').toLowerCase();
  // Super admins edit the playbook, see the prompts behind each question, and
  // regenerate the current one. Everyone else can read the playbook.
  const canAdmin = (req) => isSuperAdmin(realEmail(req));
  const canEditPlaybook = canAdmin;

  // --- Prompt log: the exact request and response behind each Kara message,
  // one file per check-in, keyed by message id. Kept out of users.json since
  // every request repeats the whole conversation.
  const promptFile = (checkinId) => join(promptsDir, `${checkinId.replace(/[^A-Za-z0-9_-]/g, '')}.json`);
  function readPrompts(checkinId) {
    try {
      return JSON.parse(readFileSync(promptFile(checkinId), 'utf-8'));
    } catch {
      return {};
    }
  }
  function savePrompt(checkinId, messageId, record) {
    mkdirSync(promptsDir, { recursive: true });
    const prompts = readPrompts(checkinId);
    prompts[messageId] = record;
    writeFileSync(promptFile(checkinId), JSON.stringify(prompts, null, 2));
  }

  // --- Check-in storage (on the user record, like agent sessions) ---
  function getCheckins(email) {
    return getUsers().find(u => u.email === email)?.karaCheckins || [];
  }

  // Re-reads users.json before writing, since a Claude call may have taken a
  // while and other requests may have saved in the meantime.
  function saveCheckin(email, checkin) {
    const users = getUsers();
    const idx = users.findIndex(u => u.email === email);
    if (idx === -1) return null;
    const list = users[idx].karaCheckins || [];
    const at = list.findIndex(c => c.id === checkin.id);
    if (at === -1) list.unshift(checkin);
    else list[at] = checkin;
    users[idx].karaCheckins = list.slice(0, CHECKIN_LIMIT);
    saveUsers(users);
    return checkin;
  }

  const summarize = (c) => ({
    id: c.id,
    title: c.title || null,
    public: !!c.public,
    mode: c.mode || 'conversation',
    dryRun: !!c.dryRun,
    pendingChanges: (c.staged || []).filter(x => x.status === 'staged').length,
    goal: c.goal,
    status: c.status,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messageCount: c.messages.length,
    hasReport: !!c.report,
  });

  // What the client sees: everything but the raw model output and the prompt
  // inputs (playbook and context snapshots).
  const clientCheckin = (c) => ({
    id: c.id,
    title: c.title || null,
    public: !!c.public,
    mode: c.mode || 'conversation',
    dryRun: !!c.dryRun,
    staged: c.staged || [],
    table: c.table || null,
    goal: c.goal,
    status: c.status,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messages: c.messages.map(({ id, role, text, at, regenerated, options, proposal, resume }) => ({ id, role, text, at, regenerated, options, proposal, resume })),
    answers: c.answers,
    report: c.report,
    reportAt: c.reportAt,
  });

  // --- Context snapshot ---
  function buildContext(user, { excludeCheckinId } = {}) {
    const org = getOrganizationByDomain(user.domain);
    const users = getUsers();
    const me = users.find(u => u.email === user.email);
    const lines = [];
    lines.push(`Person: ${me?.name || user.name || user.email} (${user.email})`);
    if (me?.department) lines.push(`Department: ${me.department}`);
    lines.push(`Today: ${new Date().toISOString().slice(0, 10)}`);
    if (!org) return lines.join('\n');

    const data = getOKRData();
    const periods = data.periods.filter(p => p.orgId === org.id);
    const periodName = (id) => periods.find(p => p.id === id)?.name;
    const activePeriodIds = new Set(periods.filter(p => p.isActive && !p.archived).map(p => p.id));
    const byId = new Map(data.objectives.map(o => [o.id, o]));
    const myId = me?.id;

    const mine = data.objectives.filter(o =>
      o.orgId === org.id &&
      (o.createdBy === user.email || (myId && (o.ownerId === myId || o.assigneeId === myId))) &&
      o.workflowStatus !== 'archived' &&
      (activePeriodIds.size === 0 || activePeriodIds.has(o.periodId)),
    );
    // Key results first, then open work, then the rest.
    const rank = (o) => (o.isKeyResult ? 0 : 2) + (o.workflowStatus === 'done' ? 1 : 0);
    mine.sort((a, b) => rank(a) - rank(b));
    const shown = mine.slice(0, CONTEXT_OBJECTIVE_LIMIT);

    const openPeriods = periods.filter(p => !p.archived);
    if (openPeriods.length) {
      lines.push('');
      lines.push('Periods (objectives belong to one):');
      for (const p of openPeriods) {
        const dates = p.startDate && p.endDate ? `, ${p.startDate.slice(0, 10)} to ${p.endDate.slice(0, 10)}` : '';
        lines.push(`- ${p.name} (${p.type}${dates}${p.isActive ? ', active' : ''})`);
      }
    }
    lines.push('');
    lines.push(`Objectives and key results this person owns, is assigned, or created (${shown.length}${mine.length > shown.length ? ` of ${mine.length}` : ''}):`);
    if (!shown.length) lines.push('(none)');
    for (const o of shown) {
      const role = [
        myId && o.ownerId === myId && 'owner',
        myId && o.assigneeId === myId && 'assignee',
        o.createdBy === user.email && 'creator',
      ].filter(Boolean).join('/');
      const bits = [
        o.isKeyResult ? 'KEY RESULT' : (o.type || o.level),
        `progress ${o.progress ?? 0}%`,
        `status ${o.status}`,
        `workflow ${o.workflowStatus}`,
        periodName(o.periodId) && `period ${periodName(o.periodId)}`,
        o.valuePoints != null && `${o.valuePoints} VP`,
        role && `role ${role}`,
      ].filter(Boolean).join(', ');
      lines.push(`- "${o.title}" [${bits}]`);
      const parent = o.parentId && byId.get(o.parentId);
      if (parent) lines.push(`  Parent: "${parent.title}"`);
      if (o.description) lines.push(`  Description: ${o.description.slice(0, 400)}`);
      if (o.nextStep || o.nextStepDate) lines.push(`  Next step: ${o.nextStep || '(none)'}${o.nextStepDate ? ` (by ${o.nextStepDate.slice(0, 10)})` : ''}`);
      for (const u of (o.progressUpdates || []).slice(-3)) {
        lines.push(`  Update ${u.createdAt?.slice(0, 10)}: ${String(u.text).slice(0, 300)}`);
      }
      for (const kr of data.keyResults.filter(k => k.objectiveId === o.id)) {
        lines.push(`  Metric: ${kr.title}: ${kr.currentValue}/${kr.targetValue} ${kr.unit || ''}`.trimEnd());
      }
    }

    const last = getCheckins(user.email).find(c => c.report && c.id !== excludeCheckinId);
    if (last) {
      lines.push('');
      lines.push(`Report from the previous check-in (${last.reportAt?.slice(0, 10)}):`);
      lines.push(last.report.slice(0, 4000));
    }
    return lines.join('\n');
  }

  const DRY_RUN_NOTE = '<mode>\nThis check-in is a dry run. Objectives the person accepts are staged, not created: they appear in the app only if the person commits the staged changes at the end of the check-in, and are dropped if they discard them. Propose objectives as usual.\n</mode>\n\n';

  function apiMessages(checkin) {
    const messages = [{
      role: 'user',
      content: `<okr_context>\n${checkin.context}\n</okr_context>\n\n<goal>\n${checkin.goal}\n</goal>\n\n${checkin.dryRun ? DRY_RUN_NOTE : ''}Start the check-in.`,
    }];
    for (const m of checkin.messages) {
      messages.push(m.role === 'kara'
        ? { role: 'assistant', content: m.raw || m.text }
        : { role: 'user', content: m.text });
    }
    return messages;
  }

  function textOf(response) {
    return response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  }

  function assertAnswered(response) {
    if (response.stop_reason === 'refusal') {
      throw Object.assign(new Error('Kara declined to respond to that. Try rephrasing.'), { status: 422 });
    }
  }

  // Objectives the check-in's person can see (mirrors /api/okr-data).
  function visibleObjectives(email) {
    const user = getUsers().find(u => u.email === email);
    const org = user && getOrganizationByDomain(user.domain);
    if (!org) return { org: null, objectives: [], data: null };
    const data = getOKRData();
    const isAdmin = org.admins?.some(a => a.email === email);
    const objectives = data.objectives.filter(o => o.orgId === org.id && (
      o.shared !== false || isAdmin || o.createdBy === email || (user.id && (o.ownerId === user.id || o.assigneeId === user.id))
    ));
    return { org, objectives, data, user };
  }

  function runTool(checkin, block) {
    if (block.name !== 'search_objectives') return `Unknown tool: ${block.name}`;
    const query = String(block.input?.query || '').toLowerCase();
    const words = [...new Set(query.split(/[^a-z0-9]+/).filter(w => w.length >= 3))];
    if (!words.length) return 'Give a few words to search for.';
    const { objectives, data } = visibleObjectives(checkin.email);
    const users = getUsers();
    const scored = objectives.map(o => {
      const title = (o.title || '').toLowerCase();
      const desc = (o.description || '').toLowerCase();
      let score = title.includes(query.trim()) ? 5 : 0;
      for (const w of words) score += (title.includes(w) ? 2 : 0) + (desc.includes(w) ? 1 : 0);
      return { o, score };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 15);
    // In a dry run, objectives staged so far count as existing.
    const staged = (checkin.staged || []).filter(x => x.status === 'staged' && words.some(w => x.title.toLowerCase().includes(w)));
    if (!scored.length && !staged.length) return `No objectives match "${block.input?.query}".`;
    return [
      ...staged.map(x => `- "${x.title}" [${x.type}, period ${x.periodName}, staged in this dry run, not created yet]`),
      ...scored.map(({ o }) => {
        const period = data.periods.find(p => p.id === o.periodId)?.name || 'no period';
        const owner = users.find(u => u.id === o.ownerId)?.name;
        return `- "${o.title}" [${o.isKeyResult ? 'key result' : o.type || o.level}, period ${period}, ${o.workflowStatus}${owner ? `, owner ${owner}` : ''}]`;
      }),
    ].join('\n');
  }

  // Someone has checked in once they've answered Kara in any check-in.
  const hasCheckedIn = (checkins) => checkins.some(c =>
    c.messages.some(m => m.role === 'user' && !m.resume) || c.table?.submittedAt);

  // Tabular check-in: Kara lays out the table from the playbook and context.
  async function buildTable(checkin) {
    const request = {
      model: KARA_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: TABLE_SCHEMA } },
      system: tableSystemPrompt(checkin.playbook),
      messages: [{
        role: 'user',
        content: `<okr_context>\n${checkin.context}\n</okr_context>\n\n<goal>\n${checkin.goal}\n</goal>\n\nPrepare the check-in table.`,
      }],
    };
    const response = await getClient().beta.messages.create(request);
    assertAnswered(response);
    const raw = textOf(response);
    let out;
    try {
      out = JSON.parse(raw);
    } catch {
      throw Object.assign(new Error('Kara could not lay out the table. Try again.'), { status: 502 });
    }
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const given = (Array.isArray(out.columns) ? out.columns : [])
      .filter(c => str(c?.question)).slice(0, TABLE_COLUMN_LIMIT)
      .map(c => ({
        section: c.section in TABLE_SECTIONS ? c.section : 'done',
        question: str(c.question),
        hint: str(c.hint),
        options: (Array.isArray(c.options) ? c.options : []).map(str).filter(Boolean).slice(0, 12),
      }));
    // Section by section, each with at least one column.
    const columns = Object.keys(TABLE_SECTIONS).flatMap(section => {
      const mine = given.filter(c => c.section === section);
      return mine.length ? mine : [{ section, question: SECTION_DEFAULT[section], hint: '', options: [] }];
    }).map((c, i) => ({ id: `c${i + 1}`, ...c }));
    const rows = (Array.isArray(out.rows) ? out.rows : [])
      .filter(r => str(r?.topic)).slice(0, TABLE_ROW_LIMIT)
      .map((r, i) => ({ id: `r${i + 1}`, topic: str(r.topic), detail: str(r.detail) }));
    if (!rows.length) {
      throw Object.assign(new Error('Kara could not lay out the table. Try again.'), { status: 502 });
    }
    const at = new Date().toISOString();
    const id = newId('km');
    savePrompt(checkin.id, id, {
      at,
      request,
      response: { model: response.model, stop_reason: response.stop_reason, usage: response.usage, text: raw },
    });
    const intro = str(out.intro) || 'Fill in what you can for each row, then submit.';
    checkin.messages = [{ id, role: 'kara', text: intro, raw, at }];
    checkin.table = { columns, rows, cells: {}, savedAt: null, submittedAt: null };
    checkin.updatedAt = at;
  }

  // Keep only cells that belong to the table, as trimmed, capped text.
  function cleanCells(table, cells) {
    const out = {};
    if (!cells || typeof cells !== 'object') return out;
    for (const row of table.rows) {
      for (const col of table.columns) {
        const v = cells[row.id]?.[col.id];
        if (typeof v === 'string' && v.trim()) (out[row.id] ||= {})[col.id] = v.slice(0, CELL_CAP);
      }
    }
    return out;
  }

  // A column's question with its section, as recorded and reported.
  // (Tables made before sections have none.)
  const columnLabel = (c) => (c.section ? `${TABLE_SECTIONS[c.section]}: ${c.question}` : c.question);

  // The filled-in table as text, for the report.
  function tableTranscript(checkin) {
    const { table } = checkin;
    const lines = [`Kara: ${checkin.messages[0]?.text || ''}`, '', 'The person filled in this table (one block per row; empty cells left out):'];
    for (const row of table.rows) {
      lines.push('', `## ${row.topic}${row.detail ? ` (${row.detail})` : ''}`);
      const filled = table.columns.filter(c => table.cells[row.id]?.[c.id]);
      if (!filled.length) lines.push('(left blank)');
      for (const c of filled) lines.push(`- ${columnLabel(c)}: ${table.cells[row.id][c.id]}`);
    }
    return lines.join('\n');
  }

  // A new objective created from a Kara check-in (accepted live, or committed
  // from a dry run).
  function newObjective({ org, user, email, title, type, period, at }) {
    return {
      id: generateId(),
      orgId: org.id,
      createdBy: email,
      shared: true,
      title,
      level: 'individual',
      type,
      ownerId: user?.id,
      periodId: period.id,
      progress: 0,
      status: 'behind',
      workflowStatus: 'todo',
      createdAt: at,
      updatedAt: at,
      history: [{
        id: generateId(),
        timestamp: at,
        userEmail: email,
        action: 'created',
        changes: [
          { field: 'title', newValue: title },
          { field: 'level', newValue: 'individual' },
          { field: 'type', newValue: type },
          { field: 'period', newValue: period.name },
          { field: 'source', newValue: 'Kara check-in' },
        ],
      }],
    };
  }

  // The proposal message a staged change came from.
  const proposalOf = (checkin, change) => checkin.messages.find(m => m.proposal?.stagedId === change.id);

  async function karaTurn(checkin, { regenerated = false } = {}) {
    const request = {
      model: KARA_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: TURN_SCHEMA } },
      cache_control: { type: 'ephemeral' },
      tools: TOOLS,
      system: turnSystemPrompt(checkin.playbook),
      messages: apiMessages(checkin),
    };
    // Tool loop: Kara may search objectives before answering. Each round's
    // request carries the whole exchange so far, so the last one is the
    // complete prompt behind this message.
    let response;
    const usage = [];
    for (let round = 0; ; round++) {
      response = await getClient().beta.messages.create(request);
      usage.push(response.usage);
      if (response.stop_reason !== 'tool_use' || round >= MAX_TOOL_ROUNDS) break;
      const results = response.content
        .filter(b => b.type === 'tool_use')
        .map(b => ({ type: 'tool_result', tool_use_id: b.id, content: runTool(checkin, b) }));
      request.messages = [...request.messages, { role: 'assistant', content: response.content }, { role: 'user', content: results }];
    }
    assertAnswered(response);
    const raw = textOf(response);
    let turn;
    try {
      turn = JSON.parse(raw);
    } catch {
      turn = { message: raw, recorded: [], done: false };
    }
    const at = new Date().toISOString();
    const id = newId('km');
    savePrompt(checkin.id, id, {
      at,
      request,
      response: { model: response.model, stop_reason: response.stop_reason, usage: usage.length === 1 ? usage[0] : usage, text: raw },
    });
    const options = Array.isArray(turn.options) ? turn.options.filter(o => typeof o === 'string' && o.trim()).slice(0, 12) : [];
    const proposal = turn.proposal?.action === 'create_objective' && turn.proposal.title
      ? { action: 'create_objective', title: turn.proposal.title, type: turn.proposal.type, period: turn.proposal.period, reason: turn.proposal.reason, status: 'pending' }
      : null;
    checkin.messages.push({
      id, role: 'kara', text: String(turn.message || ''), raw, at,
      ...(options.length && { options }),
      ...(proposal && { proposal }),
      ...(regenerated && { regenerated: true }),
    });
    for (const r of Array.isArray(turn.recorded) ? turn.recorded : []) {
      checkin.answers.push({ topic: r.topic, question: r.question, answer: r.answer, at, messageId: id });
    }
    if (turn.done) checkin.status = 'wrapping-up';
    checkin.updatedAt = at;
  }

  async function writeReport(checkin) {
    const transcript = checkin.table ? tableTranscript(checkin) : checkin.messages
      .map(m => (m.resume ? '(The person chose "Speak with Kara" to continue the session.)' : `${m.role === 'kara' ? 'Kara' : 'Person'}: ${m.text}`))
      .join('\n\n');
    const answers = checkin.answers.length
      ? checkin.answers.map(a => `- [${a.topic}] ${a.question} → ${a.answer}`).join('\n')
      : '(none recorded)';
    const STAGED_STATE = { staged: 'staged, awaiting commit or discard', committed: 'committed (created)', discarded: 'discarded (not created)' };
    const staged = checkin.dryRun
      ? `<dry_run_changes>\nThis check-in was a dry run: accepted objectives were staged, not created.\n${
        (checkin.staged || []).map(x => `- Create "${x.title}" (${x.type}, ${x.periodName}): ${STAGED_STATE[x.status] || x.status}`).join('\n') || '(no changes staged)'
      }\n</dry_run_changes>\n\n`
      : '';
    const response = await getClient().beta.messages.create({
      model: KARA_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      system: reportSystemPrompt(checkin.playbook),
      messages: [{
        role: 'user',
        content: `<okr_context>\n${checkin.context}\n</okr_context>\n\n<goal>\n${checkin.goal}\n</goal>\n\n<recorded_answers>\n${answers}\n</recorded_answers>\n\n<conversation>\n${transcript}\n</conversation>\n\n${staged}Write the check-in report.`,
      }],
    });
    assertAnswered(response);
    const now = new Date().toISOString();
    checkin.report = textOf(response).trim();
    checkin.reportAt = now;
    // A report can be written mid-session without ending it; once Kara has
    // closed the check-in, the report completes it.
    if (checkin.status === 'wrapping-up') checkin.status = 'completed';
    checkin.updatedAt = now;
  }

  function sendKaraError(res, err) {
    if (err?.missingKey) {
      return res.status(503).json({ error: "Kara isn't set up yet: a super admin needs to add an Anthropic API key in Kara's settings." });
    }
    if (err instanceof Anthropic.AuthenticationError) {
      console.error('[kara] Anthropic API key rejected:', err.message);
      return res.status(503).json({ error: "Kara's Anthropic API key was rejected. A super admin needs to update it in Kara's settings." });
    }
    if (err instanceof Anthropic.RateLimitError) {
      return res.status(429).json({ error: 'Kara is busy right now. Try again in a moment.' });
    }
    if (err instanceof Anthropic.APIError) {
      console.error(`[kara] Claude API error ${err.status}:`, err.message);
      return res.status(502).json({ error: 'Kara could not reach Claude. Try again.' });
    }
    if (err?.status) return res.status(err.status).json({ error: err.message });
    console.error('[kara] error:', err);
    return res.status(500).json({ error: 'Something went wrong with Kara.' });
  }

  // --- Routes ---
  const keyStatus = () => {
    const config = getConfig();
    const key = activeKey();
    return {
      source: config.apiKey ? 'ui' : process.env.ANTHROPIC_API_KEY ? 'env' : 'none',
      hint: key ? `…${key.slice(-4)}` : null,
      updatedAt: config.apiKey ? config.updatedAt || null : null,
      updatedBy: config.apiKey ? config.updatedBy || null : null,
    };
  };

  app.get('/api/kara/config', requireAuth, (req, res) => {
    if (!canAdmin(req)) return res.status(403).json({ error: 'Only super admins can view Kara settings.' });
    res.json(keyStatus());
  });

  // Save a new key, after checking with Anthropic that it works.
  app.put('/api/kara/config', requireAuth, async (req, res) => {
    if (!canAdmin(req)) return res.status(403).json({ error: 'Only super admins can change Kara settings.' });
    const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
    if (!apiKey) return res.status(400).json({ error: 'Paste an API key.' });
    try {
      await new Anthropic({ apiKey }).models.retrieve(KARA_MODEL);
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) return res.status(400).json({ error: 'Anthropic rejected that key. Check it and try again.' });
      if (err instanceof Anthropic.PermissionDeniedError || err instanceof Anthropic.NotFoundError) {
        return res.status(400).json({ error: `That key works but can't use ${KARA_MODEL}.` });
      }
      console.error('[kara] could not verify API key:', err?.message);
      return res.status(502).json({ error: "Couldn't reach Anthropic to check the key. Try again." });
    }
    writeFileSync(configFile, JSON.stringify({
      apiKey,
      updatedAt: new Date().toISOString(),
      updatedBy: realEmail(req),
    }, null, 2), { mode: 0o600 });
    res.json(keyStatus());
  });

  // Remove the UI-set key (falls back to ANTHROPIC_API_KEY, if the server has one).
  app.delete('/api/kara/config', requireAuth, (req, res) => {
    if (!canAdmin(req)) return res.status(403).json({ error: 'Only super admins can change Kara settings.' });
    try { unlinkSync(configFile); } catch { /* nothing saved */ }
    res.json(keyStatus());
  });

  app.get('/api/kara/playbook', requireAuth, (req, res) => {
    res.json({ ...getPlaybook(), canEdit: canEditPlaybook(req), canAdmin: canAdmin(req) });
  });

  app.put('/api/kara/playbook', requireAuth, (req, res) => {
    if (!canEditPlaybook(req)) return res.status(403).json({ error: 'Only super admins can edit the playbook.' });
    const { content } = req.body || {};
    if (typeof content !== 'string' || !content.trim()) return res.status(400).json({ error: 'Playbook cannot be empty.' });
    const playbook = {
      content: content.slice(0, PLAYBOOK_CAP),
      updatedAt: new Date().toISOString(),
      updatedBy: (req.realUser?.email || req.user.email).toLowerCase(),
    };
    writeFileSync(playbookFile, JSON.stringify(playbook, null, 2));
    res.json({ ...playbook, canEdit: true, canAdmin: canAdmin(req) });
  });

  app.get('/api/kara/checkins', requireAuth, (req, res) => {
    const checkins = getCheckins(req.user.email);
    res.json({
      checkins: checkins.map(summarize),
      // The tabular mode opens up after a first check-in; suggest the mode used last.
      canUseTable: hasCheckedIn(checkins),
      lastMode: checkins[0]?.mode || 'conversation',
    });
  });

  app.get('/api/kara/checkins/:id', requireAuth, (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Start a check-in: snapshot the playbook and context, and get Kara's opener.
  app.post('/api/kara/checkins', requireAuth, async (req, res) => {
    const goal = typeof req.body?.goal === 'string' && req.body.goal.trim()
      ? req.body.goal.trim().slice(0, 2000)
      : 'Weekly check-in on my objectives and key results';
    const mode = MODES.includes(req.body?.mode) ? req.body.mode : 'conversation';
    if (mode === 'table' && !hasCheckedIn(getCheckins(req.user.email))) {
      return res.status(403).json({ error: 'The tabular check-in opens up after your first check-in with Kara. Start with a conversation.' });
    }
    const now = new Date().toISOString();
    const checkin = {
      id: newId('kc'),
      email: req.user.email,
      goal,
      mode,
      status: 'active',
      // A table has no proposals, so nothing to stage.
      ...(mode === 'conversation' && req.body?.dryRun === true && { dryRun: true, staged: [] }),
      createdAt: now,
      updatedAt: now,
      playbook: getPlaybook().content,
      context: buildContext(req.user),
      messages: [],
      answers: [],
      report: null,
      reportAt: null,
    };
    try {
      if (mode === 'table') await buildTable(checkin);
      else await karaTurn(checkin);
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Tabular check-in: save the cells as a draft.
  app.put('/api/kara/checkins/:id/table', requireAuth, (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin?.table) return res.status(404).json({ error: 'Check-in table not found' });
    checkin.table.cells = cleanCells(checkin.table, req.body?.cells);
    checkin.table.savedAt = checkin.updatedAt = new Date().toISOString();
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Tabular check-in: submit the table. Filled cells become the recorded
  // answers (replacing those of an earlier submit), then Kara writes the
  // report. If the report fails, the answers are kept and it can be retried.
  app.post('/api/kara/checkins/:id/table/submit', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin?.table) return res.status(404).json({ error: 'Check-in table not found' });
    const { table } = checkin;
    table.cells = cleanCells(table, req.body?.cells);
    const at = new Date().toISOString();
    const answers = [];
    for (const row of table.rows) {
      for (const col of table.columns) {
        const v = table.cells[row.id]?.[col.id];
        if (v) answers.push({ topic: row.topic, question: columnLabel(col), answer: v, at });
      }
    }
    if (!answers.length) return res.status(400).json({ error: 'Fill in at least one cell before submitting.' });
    checkin.answers = answers;
    table.savedAt = table.submittedAt = checkin.updatedAt = at;
    checkin.status = 'wrapping-up';
    saveCheckin(req.user.email, checkin);
    try {
      await writeReport(checkin);
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  app.post('/api/kara/checkins/:id/messages', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    if (checkin.table) return res.status(409).json({ error: 'This is a tabular check-in: fill in its table instead.' });
    if (checkin.status === 'completed') return res.status(409).json({ error: 'This check-in is already complete.' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, MESSAGE_CAP) : '';
    if (!text) return res.status(400).json({ error: 'Message is empty.' });
    checkin.email = req.user.email;
    // Typing an answer instead of using a proposal's buttons passes on it.
    const prev = checkin.messages[checkin.messages.length - 1];
    if (prev?.proposal?.status === 'pending') prev.proposal = { ...prev.proposal, status: 'skipped' };
    // A reply after Kara's closing message reopens the conversation.
    checkin.status = 'active';
    checkin.messages.push({ id: newId('km'), role: 'user', text, at: new Date().toISOString() });
    try {
      await karaTurn(checkin);
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Accept (optionally with edits) or decline the objective Kara proposed in
  // her current question. The outcome becomes the person's answer, and Kara
  // asks her next question.
  app.post('/api/kara/checkins/:id/proposal', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    if (checkin.table) return res.status(409).json({ error: 'This is a tabular check-in: fill in its table instead.' });
    const last = checkin.messages[checkin.messages.length - 1];
    if (!last || last.role !== 'kara' || last.proposal?.status !== 'pending') {
      return res.status(409).json({ error: 'There is no pending proposal to answer.' });
    }
    checkin.email = req.user.email;
    const at = new Date().toISOString();
    let reply;
    if (req.body?.accept) {
      const { org, data, user } = visibleObjectives(req.user.email);
      if (!org) return res.status(403).json({ error: 'No organization found' });
      const title = String(req.body.title ?? last.proposal.title).trim().slice(0, 500);
      const type = String(req.body.type ?? last.proposal.type);
      const period = data.periods.find(p => p.orgId === org.id && !p.archived && (
        req.body.periodId ? p.id === req.body.periodId : p.name.toLowerCase() === String(last.proposal.period).toLowerCase()
      ));
      if (!title) return res.status(400).json({ error: 'The objective needs a title.' });
      if (!OBJECTIVE_TYPES.includes(type)) return res.status(400).json({ error: 'Pick a type for the objective.' });
      if (!period) return res.status(400).json({ error: 'Pick a period for the objective.' });
      if (checkin.dryRun) {
        const change = { id: newId('ks'), action: 'create_objective', title, type, periodId: period.id, periodName: period.name, status: 'staged', at };
        checkin.staged = [...(checkin.staged || []), change];
        last.proposal = { ...last.proposal, status: 'staged', title, type, period: period.name, stagedId: change.id };
        reply = `Yes, create it. (Staged the objective "${title}", type ${type}, period ${period.name}. This is a dry run, so it is created only if I commit the staged changes at the end.)`;
      } else {
        const objective = newObjective({ org, user, email: req.user.email, title, type, period, at });
        data.objectives.push(objective);
        saveOKRData(data);
        last.proposal = { ...last.proposal, status: 'created', title, type, period: period.name, objectiveId: objective.id };
        reply = `Yes, create it. (Created the objective "${title}", type ${type}, period ${period.name}.)`;
      }
    } else {
      last.proposal = { ...last.proposal, status: 'declined' };
      reply = "No, don't create it.";
    }
    checkin.status = 'active';
    checkin.messages.push({ id: newId('km'), role: 'user', text: reply, at });
    try {
      await karaTurn(checkin);
    } catch (err) {
      // The objective (if any) exists and the reply is recorded; keep both.
      saveCheckin(req.user.email, checkin);
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // "Speak with Kara": continue a check-in. Kara gets the playbook as it is
  // now and a fresh OKR snapshot, and is asked what her first question should
  // be when someone starts speaking with her. Reopens a finished check-in; its
  // report stays until regenerated.
  app.post('/api/kara/checkins/:id/speak', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    if (checkin.table) return res.status(409).json({ error: 'This is a tabular check-in: fill in its table instead.' });
    const prev = checkin.messages[checkin.messages.length - 1];
    if (prev?.proposal?.status === 'pending') prev.proposal = { ...prev.proposal, status: 'skipped' };
    checkin.email = req.user.email;
    checkin.playbook = getPlaybook().content;
    checkin.status = 'active';
    const context = buildContext(req.user, { excludeCheckinId: checkin.id });
    checkin.messages.push({
      id: newId('km'),
      role: 'user',
      resume: true,
      text: `(I chose "Speak with Kara" to continue this session.)\n\n<okr_context_now>\n${context}\n</okr_context_now>\n\nWhat is the first question Kara should ask when one starts speaking with Kara? Ask that question as your message.`,
      at: new Date().toISOString(),
    });
    try {
      await karaTurn(checkin);
    } catch (err) {
      // Keep the resume so Try again can pick it up.
      saveCheckin(req.user.email, checkin);
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Retry Kara's turn when the last message is the person's (a previous call
  // to Claude failed after their answer was saved).
  app.post('/api/kara/checkins/:id/continue', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    if (checkin.table) return res.status(409).json({ error: 'This is a tabular check-in: fill in its table instead.' });
    if (checkin.messages[checkin.messages.length - 1]?.role !== 'user') {
      return res.status(409).json({ error: 'Kara has already replied.' });
    }
    checkin.email = req.user.email;
    try {
      await karaTurn(checkin);
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Super admin: replace Kara's current (unanswered) question with a fresh one,
  // written against the playbook as it is now, so playbook edits can be tried
  // on a live check-in. Answers recorded by the replaced turn go with it.
  app.post('/api/kara/checkins/:id/regenerate', requireAuth, async (req, res) => {
    if (!canAdmin(req)) return res.status(403).json({ error: 'Only super admins can regenerate questions.' });
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    if (checkin.table) return res.status(409).json({ error: 'This is a tabular check-in: there is no question to regenerate.' });
    if (checkin.status === 'completed') return res.status(409).json({ error: 'This check-in is already complete.' });
    const last = checkin.messages[checkin.messages.length - 1];
    if (!last || last.role !== 'kara') return res.status(409).json({ error: "There's no unanswered question to regenerate." });
    checkin.messages.pop();
    checkin.answers = checkin.answers.filter(a => !a.messageId || a.messageId !== last.id);
    checkin.playbook = getPlaybook().content;
    checkin.email = req.user.email;
    checkin.status = 'active';
    try {
      await karaTurn(checkin, { regenerated: true });
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Super admin: the exact request sent to Claude for one of Kara's messages,
  // and what came back.
  app.get('/api/kara/checkins/:id/messages/:messageId/prompt', requireAuth, (req, res) => {
    if (!canAdmin(req)) return res.status(403).json({ error: 'Only super admins can view prompts.' });
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    const record = readPrompts(checkin.id)[req.params.messageId];
    if (!record) return res.status(404).json({ error: 'No prompt was recorded for this message.' });
    res.json(record);
  });

  // Dry run: apply every staged change to the objective tree, all or nothing.
  app.post('/api/kara/checkins/:id/changes/commit', requireAuth, (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    const pending = (checkin.staged || []).filter(x => x.status === 'staged');
    if (!pending.length) return res.status(409).json({ error: 'There are no staged changes to commit.' });
    const { org, data, user } = visibleObjectives(req.user.email);
    if (!org) return res.status(403).json({ error: 'No organization found' });
    const periodFor = (x) => data.periods.find(p => p.id === x.periodId && p.orgId === org.id && !p.archived);
    const stale = pending.filter(x => !periodFor(x));
    if (stale.length) {
      return res.status(409).json({ error: `Nothing was committed: the period of ${stale.map(x => `"${x.title}"`).join(', ')} no longer exists or is archived.` });
    }
    const at = new Date().toISOString();
    for (const x of pending) {
      const objective = newObjective({ org, user, email: req.user.email, title: x.title, type: x.type, period: periodFor(x), at });
      data.objectives.push(objective);
      Object.assign(x, { status: 'committed', objectiveId: objective.id, resolvedAt: at });
      const m = proposalOf(checkin, x);
      if (m) m.proposal = { ...m.proposal, status: 'created', objectiveId: objective.id };
    }
    saveOKRData(data);
    checkin.updatedAt = at;
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Dry run: drop every staged change. The transcript, answers and report stay.
  app.post('/api/kara/checkins/:id/changes/discard', requireAuth, (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    const pending = (checkin.staged || []).filter(x => x.status === 'staged');
    if (!pending.length) return res.status(409).json({ error: 'There are no staged changes to discard.' });
    const at = new Date().toISOString();
    for (const x of pending) {
      Object.assign(x, { status: 'discarded', resolvedAt: at });
      const m = proposalOf(checkin, x);
      if (m) m.proposal = { ...m.proposal, status: 'discarded' };
    }
    checkin.updatedAt = at;
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Generate (or regenerate) the check-in report from the conversation so far.
  app.post('/api/kara/checkins/:id/report', requireAuth, async (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    try {
      await writeReport(checkin);
    } catch (err) {
      return sendKaraError(res, err);
    }
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // Rename a check-in, or make its report public (visible to everyone signed
  // in from the same organization) or private again.
  app.patch('/api/kara/checkins/:id', requireAuth, (req, res) => {
    const checkin = getCheckins(req.user.email).find(c => c.id === req.params.id);
    if (!checkin) return res.status(404).json({ error: 'Check-in not found' });
    const { title } = req.body || {};
    if (title !== undefined) {
      if (typeof title !== 'string') return res.status(400).json({ error: 'Title must be text.' });
      const trimmed = title.trim().slice(0, 200);
      // An empty title goes back to showing the goal.
      if (trimmed) checkin.title = trimmed;
      else delete checkin.title;
    }
    if (typeof req.body?.public === 'boolean') checkin.public = req.body.public;
    saveCheckin(req.user.email, checkin);
    res.json({ checkin: clientCheckin(checkin) });
  });

  // A public check-in report: only the report, never the conversation, and only
  // to people signed in from the author's organization.
  app.get('/api/kara/reports/:id', requireAuth, (req, res) => {
    const viewerOrg = getOrganizationByDomain(req.user.domain);
    for (const u of getUsers()) {
      const checkin = (u.karaCheckins || []).find(c => c.id === req.params.id);
      if (!checkin) continue;
      const isAuthor = u.email === req.user.email;
      const sameOrg = viewerOrg && getOrganizationByDomain(u.domain)?.id === viewerOrg.id;
      if (!isAuthor && !(checkin.public && sameOrg)) break;
      if (!checkin.report) return res.status(404).json({ error: 'This check-in has no report yet.' });
      return res.json({
        id: checkin.id,
        title: checkin.title || checkin.goal,
        goal: checkin.goal,
        report: checkin.report,
        reportAt: checkin.reportAt,
        public: !!checkin.public,
        author: { name: u.name || u.email, email: u.email },
      });
    }
    res.status(404).json({ error: 'This report is not public, or it no longer exists.' });
  });

  app.delete('/api/kara/checkins/:id', requireAuth, (req, res) => {
    const users = getUsers();
    const idx = users.findIndex(u => u.email === req.user.email);
    const list = idx === -1 ? [] : users[idx].karaCheckins || [];
    const at = list.findIndex(c => c.id === req.params.id);
    if (at === -1) return res.status(404).json({ error: 'Check-in not found' });
    list.splice(at, 1);
    users[idx].karaCheckins = list;
    saveUsers(users);
    try { unlinkSync(promptFile(req.params.id)); } catch { /* none recorded */ }
    res.json({ ok: true });
  });
}
