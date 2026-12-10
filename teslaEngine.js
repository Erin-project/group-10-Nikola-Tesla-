import { loadEntries } from "./dataLoader.js";
import { normalise, compileKeyword } from "./matching.js";

// Tesla was born 10 July 1856. Used for "how old would I be today".
const BIRTH = { year: 1856, month: 7, day: 10 };

export function ageIfAlive(now = new Date()) {
  const age = now.getFullYear() - BIRTH.year;
  const month = now.getMonth() + 1;
  const hadBirthdayThisYear =
    month > BIRTH.month || (month === BIRTH.month && now.getDate() >= BIRTH.day);
  return hadBirthdayThisYear ? age : age - 1;
}

// Per-conversation state. The engine never mutates the state it is given; it returns
// an updated copy in the result, so the caller decides where to store it.
export function createState() {
  return { lastNodeId: null, rudeStrikes: 0, userName: null, ended: false };
}

// "my name is Sarah" / "call me Sarah" -> stores the name for the rest of the chat
const NAME_PATTERN = /\b(?:my name is|call me)\s+([A-Za-z]{2,20})\b/i;

// Used only if data/ is missing these entries (the validator warns about that)
const FALLBACK_NODE = {
  id: "fallback",
  type: "fallback",
  responses: ["Ask me about my name, my age, my birth date, or my inventions."],
  followUps: []
};
const ENDED_NODE = {
  id: "conversation-ended",
  type: "system",
  responses: ["Mr. Tesla has left the conversation. Please start a new conversation to speak with him again."],
  followUps: []
};

// Builds a conversation engine over validated entries.
//   rng: returns a number in [0, 1) (inject a fixed one in tests)
//   now: returns the current Date (inject a fixed one in tests)
export function createEngine(entries, { rng = Math.random, now = () => new Date() } = {}) {
  const nodes = new Map(entries.map((e) => [e.id, e]));

  const matchable = entries
    .filter((e) => Array.isArray(e.keywords) && e.keywords.length > 0)
    .map((node) => ({ node, matchers: node.keywords.map(compileKeyword) }));

  function pick(list) {
    return list[Math.min(Math.floor(rng() * list.length), list.length - 1)];
  }

  function fill(text, state) {
    return text
      .replaceAll("{ageIfAlive}", String(ageIfAlive(now())))
      .replaceAll("{userName}", state.userName ?? "my friend");
  }

  function followUpsFor(node) {
    return (node.followUps ?? [])
      .map((id) => nodes.get(id))
      .filter(Boolean)
      .map((target) => ({ id: target.id, label: target.label }));
  }

  function build(node, text, state) {
    return {
      reply: fill(text, state),
      nodeId: node.id,
      type: node.type,
      followUps: state.ended ? [] : followUpsFor(node),
      source: node.source ?? null,
      ended: state.ended,
      state
    };
  }

  // Priority first, then the longest matched keyword, then the number of keywords hit.
  // Entries that tie completely are chosen between at random.
  function findBestNode(text) {
    let best = [];
    for (const { node, matchers } of matchable) {
      const hits = matchers.filter((m) => m.regex.test(text));
      if (hits.length === 0) continue;

      const candidate = {
        node,
        priority: node.priority ?? 0,
        longest: Math.max(...hits.map((m) => m.length)),
        count: hits.length
      };
      const diff = best.length === 0
        ? 1
        : candidate.priority - best[0].priority ||
          candidate.longest - best[0].longest ||
          candidate.count - best[0].count;

      if (diff > 0) best = [candidate];
      else if (diff === 0) best.push(candidate);
    }
    return best.length > 0 ? pick(best).node : null;
  }


  // Splits a message into smaller conversational parts so Tesla can
  // recognise multiple questions or statements in one message.
  function splitIntoClauses(text) {
    return normalise(text)
      .split(/[,;.!?]+|\b(?:and also|also)\b/)
      .map((part) => part.trim())
      .filter(Boolean);
  }

  // Recognises everyday conversation that may not exist in the JSON data.
  function getSocialResponse(text) {
    if (
      /\bhow are you\b|\bhow are you doing\b|\bhow is your day\b|\bhows your day\b|\bhow has your day been\b/.test(text)
    ) {
      return "I am quite well, thank you for asking. I have always found that an interesting problem or a new idea makes for a splendid day.";
    }

    if (/\bthank you\b|\bthanks\b|\bthx\b/.test(text)) {
      return "You are most welcome. It is always a pleasure to share ideas and knowledge.";
    }

    if (/\bnice to meet you\b|\bpleased to meet you\b/.test(text)) {
      return "The pleasure is mine. I am delighted to make your acquaintance.";
    }

    if (/\bhow are things\b|\bhow is it going\b|\bhows it going\b/.test(text)) {
      return "Things are going quite well, thank you. There is always something new to think about!";
    }

    return null;
  }



  function replyFromNode(node, state) {
    const next = { ...state, lastNodeId: node.id };
    let text;

    if (node.escalating) {
      // Each repeat gets the next, firmer response; the last one ends the conversation.
      next.rudeStrikes = state.rudeStrikes + 1;
      text = node.responses[Math.min(next.rudeStrikes, node.responses.length) - 1];
      if (next.rudeStrikes >= node.responses.length) next.ended = true;
    } else {
      text = pick(node.responses);
    }
    return build(node, text, next);
  }

  function endedReply(state) {
    const node = nodes.get("conversation-ended") ?? ENDED_NODE;
    return build(node, pick(node.responses), state);
  }

  
  // Free-text input from the user.
  // Supports multiple questions, statements and everyday conversation.
  function respond(userText, state = createState()) {
    const normalisedText = normalise(userText);

    // Once Tesla has ended the conversation, only a new conversation resets him.
    if (state.ended) {
      return endedReply(state);
    }

    // Apologies reset Tesla after the first or second strike.
    const isApology =
      /\b(sorry|apologise|apologize|my bad|forgive me|i apologise|i apologize)\b/.test(normalisedText);

    if (isApology && state.rudeStrikes > 0) {
      const nextState = {
        ...state,
        lastNodeId: "apology",
        rudeStrikes: 0,
        ended: false
      };

      const apologyNode = {
        id: "apology",
        type: "response",
        followUps: []
      };

      return build(
        apologyNode,
        "I appreciate your apology. Let us put that behind us and return to a more pleasant conversation.",
        nextState
      );
    }

    const responses = [];
    const matchedNodeIds = new Set();
    let nextState = { ...state };

    // Recognise the user's name.
    const nameMatch = NAME_PATTERN.exec(userText);

    if (nameMatch && nodes.has("user-name-given")) {
      const name =
        nameMatch[1][0].toUpperCase() +
        nameMatch[1].slice(1).toLowerCase();

      nextState.userName = name;

      const nameNode = nodes.get("user-name-given");
      const nameResult = replyFromNode(nameNode, nextState);

      nextState = nameResult.state;
      responses.push(nameResult.reply);
      matchedNodeIds.add(nameNode.id);
    }

    // Break the message into clauses and process each independently.
    const clauses = splitIntoClauses(userText);

    for (const clause of clauses) {
      if (responses.length >= 3) break;

      // Recognise everyday social conversation.
      const socialReply = getSocialResponse(clause);

      if (socialReply && !responses.includes(socialReply)) {
        responses.push(socialReply);
      }

      // Find the best matching topic for this part of the message.
      const node = findBestNode(clause);

      if (!node || matchedNodeIds.has(node.id)) {
        continue;
      }

      // Do not let a message containing rude language bypass Tesla's
      // existing escalating-response system.
      if (node.escalating) {
        return replyFromNode(node, nextState);
      }

      // Avoid repeating the same topic if the user mentions it twice.
      matchedNodeIds.add(node.id);

      const result = replyFromNode(node, nextState);

      nextState = result.state;
      responses.push(result.reply);

      if (nextState.ended) break;
    }

    // If nothing was recognised, use the existing fallback response.
    if (responses.length === 0) {
      const fallback =
        findBestNode(normalisedText) ??
        nodes.get("fallback") ??
        FALLBACK_NODE;

      return replyFromNode(fallback, nextState);
    }

    // Combine the individual answers into one natural response.
    const combinedReply = responses.join(" ");

    // Collect follow-up suggestions from the matched topics.
    const followUps = [];
    const addedFollowUps = new Set();

    for (const nodeId of matchedNodeIds) {
      const node = nodes.get(nodeId);
      if (!node) continue;

      for (const followUp of followUpsFor(node)) {
        if (!addedFollowUps.has(followUp.id)) {
          followUps.push(followUp);
          addedFollowUps.add(followUp.id);
        }
      }
    }

    return {
      reply: fill(combinedReply, nextState),
      nodeId: matchedNodeIds.size === 1
        ? [...matchedNodeIds][0]
        : "multiple-topics",
      type: "response",
      followUps: nextState.ended ? [] : followUps.slice(0, 5),
      source: null,
      ended: nextState.ended,
      state: nextState
    };
  }


  // A button the user clicked (a follow-up suggestion). Returns null for an unknown
  // or non-selectable id so the API can answer with a 400.
  function respondToNode(nodeId, state = createState()) {
    if (state.ended) return endedReply(state);

    const node = nodes.get(nodeId);
    if (!node || node.type === "system" || typeof node.label !== "string") return null;
    return { ...replyFromNode(node, state), choiceLabel: node.label };
  }

  // Start of a conversation: a greeting plus suggested topics
  function startConversation() {
    const state = createState();
    const node = nodes.get("greeting") ?? FALLBACK_NODE;
    return replyFromNode(node, state);
  }

  return { respond, respondToNode, startConversation };
}

// Default engine over the real data/ folder
const defaultEngine = createEngine(loadEntries());
export const { respond, respondToNode, startConversation } = defaultEngine;

// Kept for older code that expects plain strings; prefer respond() / startConversation().
export function getTeslaReply(userText) {
  return defaultEngine.respond(userText).reply;
}
export function getTeslaGreeting() {
  return defaultEngine.startConversation().reply;
}
