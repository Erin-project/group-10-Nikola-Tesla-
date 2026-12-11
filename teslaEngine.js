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


// "my name is Sarah" / "call me Sarah" -> stores the name for the rest of the chat
const NAME_PATTERN = /\b(?:my name is|call me)\s+([A-Za-z]{2,20})\b/i;


const MAX_PARTS = 4; // most paragraphs combined into one reply

const SOCIAL_RESPONSES = [
  { pattern: /\bhow are you\b|\bhow are things\b|\bhow have you been\b/,
    reply: "I am very well, thank you for asking! I hope you are keeping well too." },
  { pattern: /\bhow is your day\b|\bhows your day\b|\bhow has your day been\b/,
    reply: "It has been an interesting day, filled with thoughts of electricity and invention! How is yours?" },
  { pattern: /\bthank you\b|\bthanks\b|\bcheers\b/,
    reply: "You are most welcome. It is a pleasure to be of assistance." },
  { pattern: /\bnice to meet you\b|\bpleased to meet you\b/,
    reply: "The pleasure is mine. I am always glad to meet someone curious about science and invention." },
  { pattern: /\bwhat are you doing\b|\bwhat have you been doing\b/,
    reply: "I have been occupied with thoughts of electricity, invention and the possibilities of science." }
];

export function createState() {
  return { lastNodeId: null, rudeStrikes: 0, userName: null, ended: false, variants: {} };
}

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

   // Chooses a response index, never repeating the one used last time for this node.
  function pickVariant(node, state) {
    const count = node.responses.length;
    if (count === 1) return 0;
    let index = Math.min(Math.floor(rng() * count), count - 1);
    if (index === state.variants?.[node.id]) index = (index + 1) % count;
    return index;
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

   // Finds up to `limit` relevant topics, ranked by priority, longest keyword, then hit count.
  // If nothing matches exactly, a second pass forgives typos in longer keywords.
  function findBestNodes(text, limit = 3) {
    const rank = (test) => {
      const found = [];
      for (const { node, matchers } of matchable) {
        const hits = matchers.filter(test);
        if (hits.length === 0) continue;
        found.push({
          node,
          priority: node.priority ?? 0,
          longest: Math.max(...hits.map((m) => m.length)),
          count: hits.length
        });
      }
      return found;
    };

    let candidates = rank((m) => m.regex.test(text));
    if (candidates.length === 0) candidates = rank((m) => m.fuzzy?.(text));

    candidates.sort((a, b) =>
      b.priority - a.priority || b.longest - a.longest || b.count - a.count
    );
    return candidates.slice(0, limit).map((c) => c.node);
  }


  // Understand short follow-up questions using the previous conversation topic.
  function getContextualFollowUp(text, state) {
    const previousNode = nodes.get(state.lastNodeId);

    if (!previousNode || ["system", "fallback", "greeting", "farewell"].includes(previousNode.type)) {
      return null;
    }

    let responseType = null;

    if (
      /\b(tell me more|more about|elaborate|go on|explain further|expand on that)\b/.test(text)
    ) {
      responseType = "more";
    } else if (
      /\b(why|why is that|why did that happen|what was the reason)\b/.test(text)
    ) {
      responseType = "why";
    } else if (
      /\b(how did you|how was that|how did that happen|explain how)\b/.test(text)
    ) {
      responseType = "how";
    } else if (
      /\b(what happened next|what came next|then what|what followed)\b/.test(text)
    ) {
      responseType = "next";
    }

    if (!responseType) return null;

    const availableResponses =
      previousNode.followUpResponses?.[responseType];

    // Use a response written specifically for this topic and question type.
    if (Array.isArray(availableResponses) && availableResponses.length > 0) {
      return build(
        previousNode,
        pick(availableResponses),
        { ...state, lastNodeId: previousNode.id }
      );
    }

    // Do not invent historical details if the data has no suitable answer.
    const topic = previousNode.label || previousNode.id.replaceAll("-", " ");

    const prompts = {
      more: `Certainly. We were discussing ${topic}. Which particular aspect would you like me to explore further?`,
      why: `An interesting question. We were discussing ${topic}, but could you clarify which part you would like me to explain?`,
      how: `I should be delighted to explain. Which part of ${topic} are you curious about?`,
      next: `There is more to explore about ${topic}. Which part would you like to hear about next?`
    };

    return build(
      previousNode,
      prompts[responseType],
      { ...state, lastNodeId: previousNode.id }
    );
  }



  function replyFromNode(node, state) {
    const next = { ...state, lastNodeId: node.id };
    let text;

    if (node.escalating) {
      next.rudeStrikes = state.rudeStrikes + 1;
      text = node.responses[Math.min(next.rudeStrikes, node.responses.length) - 1];
      if (next.rudeStrikes >= node.responses.length) next.ended = true;
    } else {
      const index = pickVariant(node, state);
      text = node.responses[index];
      next.variants = { ...(state.variants ?? {}), [node.id]: index };
    }
    return build(node, text, next);
  }

  function endedReply(state) {
    const node = nodes.get("conversation-ended") ?? ENDED_NODE;
    return build(node, pick(node.responses), state);
  }

  
    // Free-text input. Handles several topics, small talk, names, typos and short follow-ups.
  function respond(userText, state = createState()) {
    const text = normalise(userText);

    // Once Tesla has left, only a new conversation can reset him.
    if (state.ended) return endedReply(state);

    // An apology after a rude strike resets Tesla's mood.
    const isApology =
      /\b(sorry|apologise|apologize|my bad|forgive me|i apologise|i apologize)\b/.test(text);
    if (isApology && state.rudeStrikes > 0) {
      return build(
        { id: "apology", type: "response", followUps: [] },
        "I appreciate your apology. Let us put that behind us and return to a more pleasant conversation.",
        { ...state, lastNodeId: "apology", rudeStrikes: 0, ended: false }
      );
    }

    // Strip "my name is X" before topic matching so the word "name" does not
    // also trigger the "Who are you?" topic.
    const nameMatch = NAME_PATTERN.exec(userText);
    const topicText = nameMatch ? normalise(userText.replace(nameMatch[0], " ")) : text;
    const matched = findBestNodes(topicText, 3);

    // Rude input is handled alone so no other answer can bypass the strike system.
    const rudeNode = matched.find((n) => n.escalating);
    if (rudeNode) return replyFromNode(rudeNode, { ...state });

    const social = SOCIAL_RESPONSES.filter((s) => s.pattern.test(text)).map((s) => s.reply);
    const greetingMatched = matched.some((n) => n.id === "greeting");

    // If the message has more than a greeting in it, answer with a short salutation
    // instead of the full greeting node (avoids "Greetings! I am Tesla..." + a second intro).
    const shortGreeting =
      greetingMatched && (matched.length > 1 || Boolean(nameMatch) || social.length > 0);
    const topicNodes = matched.filter((n) => !(shortGreeting && n.id === "greeting"));

    let current = { ...state };
    const replies = [];

    if (shortGreeting) replies.push("Greetings!");

    if (nameMatch && nodes.has("user-name-given")) {
      const name = nameMatch[1][0].toUpperCase() + nameMatch[1].slice(1).toLowerCase();
      current.userName = name;
      const nameResult = replyFromNode(nodes.get("user-name-given"), current);
      current = nameResult.state;
      replies.push(nameResult.reply);
    }

    replies.push(...social);

    for (const node of topicNodes) {
      if (replies.length >= MAX_PARTS) break;
      const result = replyFromNode(node, current);
      current = result.state;
      replies.push(result.reply);
      if (current.ended) break;
    }

    // Nothing recognised: try a short follow-up ("tell me more", "why?") before the fallback.
    if (replies.length === 0) {
      const contextual = getContextualFollowUp(text, current);
      if (contextual) return contextual;
      return replyFromNode(nodes.get("fallback") ?? FALLBACK_NODE, current);
    }

    // Merge follow-up chips, skipping topics just answered and duplicates.
    const answered = new Set(topicNodes.map((n) => n.id));
    const seen = new Set();
    const followUps = [];
    for (const node of topicNodes) {
      for (const f of followUpsFor(node)) {
        if (!answered.has(f.id) && !seen.has(f.id)) {
          seen.add(f.id);
          followUps.push(f);
        }
      }
    }
    // Small talk on its own still offers topics, so the user is never left stuck.
    if (followUps.length === 0 && !current.ended) {
      followUps.push(...followUpsFor(nodes.get("greeting") ?? FALLBACK_NODE));
    }

    const lastNode = topicNodes[topicNodes.length - 1];
    const combined = build(
      { id: lastNode?.id ?? "small-talk", type: "response", followUps: [] },
      replies.join(" "),
      current
    );

    return {
      ...combined,
      followUps: current.ended ? [] : followUps,
      source: topicNodes.length === 1 ? topicNodes[0].source ?? null : null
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
