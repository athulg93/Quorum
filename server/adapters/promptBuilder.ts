import type { ArtifactType, Message } from '../../src/shared/types.ts';
import type { AdapterTaskInput } from './types.ts';

export const VERBATIM_MESSAGE_WINDOW = 4;
const MAX_SUMMARY_CHARS = 2600;
const MAX_MESSAGE_SUMMARY_CHARS = 240;

function stripCodeBlocksWithMarkers(raw: string): { text: string; codeNotes: string[] } {
  const codeNotes: string[] = [];
  const text = raw.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_match, lang: string, body: string) => {
    const lineCount = body.trim() ? body.trim().split(/\r?\n/).length : 0;
    const label = (lang || 'code').toLowerCase();
    codeNotes.push(`[${label}, ${lineCount} lines]`);
    return ' ';
  });
  return { text, codeNotes };
}

/**
 * Deterministically distills a single older message into a short high-signal line
 * using pure string heuristics (zero LLM calls / zero extra token spend).
 */
export function summarizeMessageDeterministically(msg: Message): string {
  const speaker = msg.role ? `${msg.senderName} (${msg.role})` : msg.senderName;
  const tag = msg.roundLabel ? ` [${msg.roundLabel}]` : '';
  const { text, codeNotes } = stripCodeBlocksWithMarkers(msg.content);

  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#{1,6}\s+/, '').trim())
    .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l));

  // Prioritize headings, decisions, bullet points, and open questions
  const signalLines = rawLines.filter((l) =>
    /^([-*]|\d+\.)\s+/.test(l) ||
    /\b(recommend|decision|agree|disagree|risk|constraint|block|approve|reject|question|next)\b|\?/i.test(l)
  );

  const chosen = (signalLines.length > 0 ? signalLines : rawLines)
    .slice(0, 3)
    .map((l) => l.replace(/\s+/g, ' '))
    .join(' · ');

  const codeSuffix = codeNotes.length > 0 ? ` ${codeNotes.join(' ')}` : '';
  const bodyMax = Math.max(80, MAX_MESSAGE_SUMMARY_CHARS - codeSuffix.length);
  const clipped =
    chosen.length > bodyMax ? `${chosen.slice(0, bodyMax - 1).trimEnd()}…` : chosen;

  return `- **${speaker}${tag}**: ${clipped || '(no text)'}${codeSuffix}`;
}

/**
 * Pure programmatic rolling summary for messages older than VERBATIM_MESSAGE_WINDOW.
 * Caps total summary length so long multi-turn chats stay within a predictable budget.
 */
export function buildRollingContextSummary(olderMessages: Message[]): string {
  const eligible = olderMessages.filter(
    (m) => m.status !== 'error' && m.content.trim().length > 0
  );
  if (eligible.length === 0) return '';

  const bullets = eligible.map((m) => summarizeMessageDeterministically(m));
  const kept: string[] = [];
  let usedChars = 0;

  // Walk newest-to-oldest within olderMessages so recent context survives under tight budgets
  for (let i = bullets.length - 1; i >= 0; i--) {
    const line = bullets[i];
    if (usedChars + line.length + 1 > MAX_SUMMARY_CHARS && kept.length > 0) {
      const omitted = eligible.slice(0, i + 1);
      const speakers = Array.from(new Set(omitted.map((m) => m.senderName))).join(', ');
      kept.unshift(
        `- *Earlier ${omitted.length} turn(s) compacted (${speakers})*`
      );
      break;
    }
    kept.unshift(line);
    usedChars += line.length + 1;
  }

  return kept.join('\n');
}

export function buildSystemPrompt(input: AdapterTaskInput): string {
  const { agent, room } = input;
  const formatRoleLabel = (role: string, seniority?: string) => {
    if (!seniority) return role;
    return role.toLowerCase().includes(seniority.toLowerCase()) ? role : `${seniority} ${role}`;
  };

  const agentRoleLabel = formatRoleLabel(agent.role, agent.seniority);
  const peers = room.agents
    .filter((a) => a.id !== agent.id)
    .map((a) => `- ${a.name} (${formatRoleLabel(a.role, a.seniority)})`)
    .join('\n');

  const permSummary = [
    agent.permissions.canReadWorkspace ? 'Can read attached workspace files' : 'No workspace read access',
    agent.permissions.canProposeEdits
      ? 'Can propose file edits (subject to human approval gate)'
      : 'Advisory only (no workspace edits)',
    agent.permissions.canRequestCommands
      ? 'Can suggest local commands (subject to human approval)'
      : 'No command execution',
  ].join('; ');

  return [
    `You are ${agent.name}, participating in the Quorum multi-agent collaboration chat "${room.title}".`,
    `Assigned Role & Level: ${agentRoleLabel}.`,
    agent.customInstructions ? `Persona & Instructions: ${agent.customInstructions}` : '',
    agent.individualContext ? `Individual Seat Context: ${agent.individualContext}` : '',
    `Active Chat Flow Mode: ${room.mode}.`,
    peers ? `Other Players in Chat:\n${peers}` : 'You are currently the only AI player in this chat.',
    `Permissions: ${permSummary}.`,
    '',
    'Collaboration guidelines:',
    '- Stay strictly in your assigned role and address peers or the human conductor directly by name when relevant.',
    '- Be concise, concrete, and structured (use clear markdown headings and bullet points; avoid filler).',
    '- Challenge weak assumptions constructively when reviewing peers, and explicitly call out unresolved risks or questions.',
    '- If you produce a concrete code module or formal document meant for the workspace, wrap it in a fenced markdown code block with a language tag.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildTurnPrompt(input: AdapterTaskInput): string {
  const { room, directive, roundLabel, handoffContext, workspaceSnippets, agent } = input;
  const sections: string[] = [];

  if (room.sharedContext.trim()) {
    sections.push(`## Shared Room Context\n${room.sharedContext.trim()}`);
  }

  if (agent.permissions.canReadWorkspace && workspaceSnippets.length > 0) {
    const fileBlocks = workspaceSnippets
      .map((snippet) => {
        const truncated =
          snippet.content.length > 4000
            ? `${snippet.content.slice(0, 4000)}\n... [truncated]`
            : snippet.content;
        return `### File: ${snippet.path}\n\`\`\`\n${truncated}\n\`\`\``;
      })
      .join('\n\n');
    sections.push(`## Attached Workspace Files\n${fileBlocks}`);
  }

  const olderMessages =
    room.messages.length > VERBATIM_MESSAGE_WINDOW
      ? room.messages.slice(0, -VERBATIM_MESSAGE_WINDOW)
      : [];
  const recentMessages = room.messages.slice(-VERBATIM_MESSAGE_WINDOW);

  const rollingSummary = buildRollingContextSummary(olderMessages);
  if (rollingSummary) {
    sections.push(
      `## Earlier Conversation Summary (${olderMessages.length} older turn${
        olderMessages.length === 1 ? '' : 's'
      }, programmatic)\n${rollingSummary}`
    );
  }

  if (recentMessages.length > 0) {
    const transcript = recentMessages
      .map((m) => {
        const speaker = m.role ? `${m.senderName} (${m.role})` : m.senderName;
        const tag = m.roundLabel ? ` [${m.roundLabel}]` : '';
        return `**${speaker}${tag}**:\n${m.content}`;
      })
      .join('\n\n---\n\n');
    sections.push(
      `## Recent Conversation (Last ${recentMessages.length} Turn${
        recentMessages.length === 1 ? '' : 's'
      } Verbatim)\n${transcript}`
    );
  }

  if (handoffContext) {
    sections.push(`## Focused Handoff Reference\n${handoffContext}`);
  }

  sections.push(
    `## Current Turn Directive${roundLabel ? ` (${roundLabel})` : ''}\nRespond as ${agent.name} (${agent.role}):\n${directive}`
  );

  return sections.join('\n\n');
}

export function buildPortableRelayPacket(input: AdapterTaskInput): string {
  const system = buildSystemPrompt(input);
  const user = buildTurnPrompt(input);
  return `# QUORUM NEUTRAL RELAY PACKET\n# Target Agent: ${input.agent.name} (${input.agent.role})\n# Adapter: ${input.config.name} (${input.config.protocol})\n\n${system}\n\n---\n\n${user}`;
}

export interface ExtractedArtifactCandidate {
  title: string;
  type: ArtifactType;
  language: string;
  content: string;
  targetWorkspacePath?: string;
}

/**
 * Deterministically inspects a completed agent message for substantial code blocks
 * or structured briefs so they can be promoted to inspectable room artifacts.
 */
export function extractArtifactCandidate(
  content: string,
  agentRole: string,
  attachedFiles: string[]
): ExtractedArtifactCandidate | null {
  const codeBlockMatch = content.match(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/);
  if (codeBlockMatch && codeBlockMatch[2].trim().length >= 80) {
    const lang = (codeBlockMatch[1] || 'text').toLowerCase();
    const code = codeBlockMatch[2].trim();
    const pathMatch = content.match(/`([a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|sql|md|json|yaml|yml))`/);
    const inferredTarget = pathMatch?.[1] || attachedFiles.find((f) => f.endsWith('.ts') || f.endsWith('.md'));

    const isCode = !['markdown', 'md', 'text', ''].includes(lang);
    return {
      title: inferredTarget
        ? `Proposed Update: ${inferredTarget}`
        : `${agentRole} ${isCode ? 'Code Artifact' : 'Document Draft'}`,
      type: isCode ? 'code' : 'architecture_doc',
      language: lang || 'text',
      content: code,
      targetWorkspacePath: inferredTarget,
    };
  }

  // Detect substantial structured markdown specification or decision brief
  const headingMatches = content.match(/^#{2,3}\s+.+$/gm);
  if (headingMatches && headingMatches.length >= 2 && content.trim().length >= 520) {
    const firstHeading = headingMatches[0].replace(/^#{2,3}\s+/, '').trim();
    const roleLower = agentRole.toLowerCase();
    let type: ArtifactType = 'decision_brief';
    if (roleLower.includes('architect')) type = 'architecture_doc';
    else if (roleLower.includes('review') || roleLower.includes('critic')) type = 'review_report';
    else if (roleLower.includes('test')) type = 'test_plan';

    return {
      title: firstHeading.slice(0, 72),
      type,
      language: 'markdown',
      content: content.trim(),
    };
  }

  return null;
}
