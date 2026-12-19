import type {
  AgentInstance,
  QueuedTurn,
  Room,
  WorkflowDefinition,
} from '../../src/shared/types.ts';
import { createId } from '../persistence.ts';

/**
 * Pure deterministic, provider-neutral turn planner.
 * Never invokes any LLM or vendor SDK—all scheduling follows explicit
 * collaboration rules or direct human conductor choices.
 */
export function planTurnsForPrompt(
  room: Room,
  userPrompt: string,
  options: {
    mentionedAgentIds?: string[];
    customWorkflow?: WorkflowDefinition | null;
    revisionForApprovalId?: string;
  } = {}
): QueuedTurn[] {
  const { mentionedAgentIds = [], customWorkflow = null, revisionForApprovalId } = options;

  const finalizeTurns = (rawTurns: QueuedTurn[]): QueuedTurn[] => {
    if (!revisionForApprovalId) return rawTurns;
    // Revision workflows must never create conflicting intermediate approval gates;
    // all requested revision turns execute cleanly before returning to the bound gate.
    return rawTurns
      .filter((t) => t.type !== 'approval_gate')
      .map((t) => ({
        ...t,
        revisionForApprovalId,
        requireApprovalAfter: undefined,
        status: 'queued',
      }));
  };

  const agents = room.agents;
  if (agents.length === 0) return [];

  const mentionedAgents = mentionedAgentIds
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is AgentInstance => Boolean(a));

  // Explicit @mentions always honor human conductor targeting first
  if (mentionedAgents.length > 0) {
    if (mentionedAgents.length > 1 && room.mode === 'parallel') {
      return finalizeTurns([
        {
          id: createId('qt'),
          type: 'agent',
          agentIds: mentionedAgents.map((a) => a.id),
          label: `Parallel · ${mentionedAgents.map((a) => a.name).join(', ')}`,
          directive: userPrompt,
        },
      ]);
    }
    return finalizeTurns(
      mentionedAgents.map((agent) => ({
        id: createId('qt'),
        type: 'agent',
        agentId: agent.id,
        label: `Directed Turn · ${agent.name} (${agent.role})`,
        directive: userPrompt,
      }))
    );
  }

  switch (room.mode) {
    case 'manual_conductor':
      // Human conductor decides explicitly when and whom to invoke next
      return [];

    case 'parallel':
      return finalizeTurns([
        {
          id: createId('qt'),
          type: 'agent',
          agentIds: agents.map((a) => a.id),
          label: `Parallel Dispatch (${agents.length} agents)`,
          directive: `Respond independently from your assigned role to the conductor's prompt:\n${userPrompt}`,
        },
      ]);

    case 'sequential':
      return finalizeTurns(
        agents.map((agent, idx) => ({
          id: createId('qt'),
          type: 'agent',
          agentId: agent.id,
          label: `Step ${idx + 1} · ${agent.name} (${agent.role})`,
          directive:
            idx === 0
              ? userPrompt
              : `Build on the previous turn(s) in sequence from your perspective as ${agent.role}. Original goal:\n${userPrompt}`,
        }))
      );

    case 'roundtable':
      return finalizeTurns(
        agents.map((agent, idx) => ({
          id: createId('qt'),
          type: 'agent',
          agentId: agent.id,
          label: `Roundtable ${idx + 1}/${agents.length} · ${agent.name}`,
          directive:
            idx === 0
              ? `Open the roundtable discussion on:\n${userPrompt}`
              : `React to the points raised so far in this roundtable, highlight agreements or blind spots, and contribute your ${agent.role} perspective on:\n${userPrompt}`,
        }))
      );

    case 'debate': {
      const proposer = agents[0];
      const challenger =
        agents.find((a) => /critic|review|security/i.test(a.role) && a.id !== proposer.id) ??
        agents[1] ??
        proposer;
      const synthesizer = agents.find((a) => a.id !== proposer.id && a.id !== challenger.id);

      const turns: QueuedTurn[] = [
        {
          id: createId('qt'),
          type: 'agent',
          agentId: proposer.id,
          label: `Debate 1 · Proposal (${proposer.name})`,
          directive: `Present a clear, defensible proposal addressing:\n${userPrompt}`,
        },
      ];

      if (challenger.id !== proposer.id) {
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: challenger.id,
          label: `Debate 2 · Counter-Argument (${challenger.name})`,
          directive: `Directly challenge ${proposer.name}'s proposal. Expose hidden assumptions, failure modes, and offer a competing approach.`,
        });
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: proposer.id,
          label: `Debate 3 · Rebuttal & Refinement (${proposer.name})`,
          directive: `Respond directly to ${challenger.name}'s critiques: concede valid flaws, defend core invariants, and refine the proposal.`,
        });
      }

      if (synthesizer) {
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: synthesizer.id,
          label: `Debate 4 · Evaluation & Verdict (${synthesizer.name})`,
          directive: `Evaluate the debate between ${proposer.name} and ${challenger.name}. Summarize trade-offs, open risks, and your recommendation.`,
        });
      }
      return finalizeTurns(turns);
    }

    case 'supervisor': {
      const supervisor = agents.find((a) => a.isSupervisor) ?? agents[0];
      const specialists = agents.filter((a) => a.id !== supervisor.id);
      const turns: QueuedTurn[] = [
        {
          id: createId('qt'),
          type: 'agent',
          agentId: supervisor.id,
          label: `Supervisor Delegation · ${supervisor.name}`,
          directive: `As designated supervisor seat, decompose the task and assign clear questions to ${
            specialists.map((s) => `${s.name} (${s.role})`).join(', ') || 'the room'
          }:\n${userPrompt}`,
        },
      ];
      for (const spec of specialists) {
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: spec.id,
          label: `Delegated Task · ${spec.name} (${spec.role})`,
          directive: `Execute the sub-task delegated to you by ${supervisor.name} in the previous turn.`,
        });
      }
      if (specialists.length > 0) {
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: supervisor.id,
          label: `Supervisor Synthesis · ${supervisor.name}`,
          directive: `Review all specialist outputs above and produce a cohesive final recommendation, noting any unresolved issues for the human conductor.`,
        });
      }
      return finalizeTurns(turns);
    }

    case 'consensus': {
      const moderator =
        agents.find((a) => /moderator|product|architect/i.test(a.role)) ?? agents[0];
      const turns: QueuedTurn[] = agents.map((agent, idx) => ({
        id: createId('qt'),
        type: 'agent',
        agentId: agent.id,
        label: `Position ${idx + 1} · ${agent.name} (${agent.role})`,
        directive: `State your core position, non-negotiable constraints, and preferred direction for:\n${userPrompt}`,
      }));
      turns.push({
        id: createId('qt'),
        type: 'agent',
        agentId: moderator.id,
        label: `Consensus Summary · ${moderator.name}`,
        directive: `Synthesize all participant positions into: (1) Points of Consensus, (2) Remaining Disagreements, (3) Unresolved Questions, and (4) Recommended Decision.`,
      });
      return finalizeTurns(turns);
    }

    case 'human_in_the_loop': {
      if (revisionForApprovalId) {
        // Revision cycles in Human-in-the-Loop plan all participating seats cleanly without
        // inserting intermediate approval gates; the existing pending gate handles final sign-off.
        return finalizeTurns(
          agents.map((agent, idx) => ({
            id: createId('qt'),
            type: 'agent',
            agentId: agent.id,
            label: `Revision ${idx + 1} · ${agent.name} (${agent.role})`,
            directive: `Revise the proposal from your ${agent.role} seat addressing the conductor's feedback:\n${userPrompt}`,
          }))
        );
      }

      const turns: QueuedTurn[] = [];
      agents.forEach((agent, idx) => {
        turns.push({
          id: createId('qt'),
          type: 'agent',
          agentId: agent.id,
          label: `Step ${idx + 1} · ${agent.name} (${agent.role})`,
          directive:
            idx === 0
              ? `Draft an initial proposal for human review:\n${userPrompt}`
              : `Continue the approved plan from your ${agent.role} seat, building on previous feedback.`,
        });
        if (idx === 0 && agents.length > 1) {
          turns.push({
            id: createId('qt'),
            type: 'approval_gate',
            label: `Human Approval Gate after ${agent.name}`,
            directive: `Review ${agent.name}'s proposal before continuing to ${agents[1].name} (${agents[1].role}).`,
          });
        }
      });
      return turns;
    }

    case 'custom': {
      if (!customWorkflow || customWorkflow.steps.length === 0) {
        return finalizeTurns(
          agents.map((agent, idx) => ({
            id: createId('qt'),
            type: 'agent',
            agentId: agent.id,
            label: `Step ${idx + 1} · ${agent.name}`,
            directive: userPrompt,
          }))
        );
      }

      const turns: QueuedTurn[] = [];
      for (const step of customWorkflow.steps) {
        if (step.executionType === 'parallel' || step.targetRole === 'All Agents') {
          turns.push({
            id: createId('qt'),
            type: 'agent',
            agentIds: agents.map((a) => a.id),
            label: `${step.label} (Parallel)`,
            directive: `${step.directive}\n\nUser request:\n${userPrompt}`,
          });
        } else {
          const matched =
            agents.find((a) => a.role.toLowerCase() === step.targetRole.toLowerCase()) ??
            agents.find((a) => a.role.toLowerCase().includes(step.targetRole.toLowerCase())) ??
            agents[0];
          turns.push({
            id: createId('qt'),
            type: 'agent',
            agentId: matched.id,
            label: `${step.label} · ${matched.name}`,
            directive: `${step.directive}\n\nUser request:\n${userPrompt}`,
          });
        }

        if (step.requireHumanApproval) {
          turns.push({
            id: createId('qt'),
            type: 'approval_gate',
            label: `Approval Gate · ${step.label}`,
            directive:
              step.stoppingCondition ||
              `Review output from "${step.label}" before continuing the workflow.`,
          });
        }
      }
      return finalizeTurns(turns);
    }
  }
}
