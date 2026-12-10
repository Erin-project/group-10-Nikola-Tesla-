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
  
  // Finds several relevant topics in one message, ranked by priority and match quality.
  function findBestNodes(text, limit = 3) {
    const candidates = [];

    for (const { node, matchers } of matchable) {
      const hits = matchers.filter((m) => m.regex.test(text));
      if (hits.length === 0) continue;

      candidates.push({
        node,
        priority: node.priority ?? 0,
        longest: Math.max(...hits.map((m) => m.length)),
        count: hits.length
      });
    }

    candidates.sort((a, b) =>
      b.priority - a.priority ||
      b.longest - a.longest ||
      b.count - a.count
    );

    return candidates
      .slice(0, limit)
      .map((candidate) => candidate.node);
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
 
  // Recognise everyday conversation beyond historical questions.
  function getSocialResponse(text) {
    if (
      /\bhow are you\b|\bhow are you doing\b|\bhow is your day\b|\bhows your day\b|\bhow has your day been\b|\bare you well\b/.test(text)
    ) {
      return pick([
        "I am quite well, thank you for asking. I have always found that an interesting problem or a new idea makes for a splendid day.",
        "Very well, thank you! My mind is always occupied by electricity, invention and the possibilities of science.",
        "I am in good spirits, my friend. It is a pleasure to have someone interested in conversation."
      ]);
    }

    if (
      /\bthank you\b|\bthanks\b|\bthx\b|\bthankyou\b/.test(text)
    ) {
      return pick([
        "You are most welcome. It is always a pleasure to share ideas and knowledge.",
        "Think nothing of it! Knowledge is most valuable when it is shared.",
        "The pleasure is mine. I am delighted I could be of assistance."
      ]);
    }

    if (
      /\bnice to meet you\b|\bpleased to meet you\b|\bgood to meet you\b/.test(text)
    ) {
      return "The pleasure is mine. I am delighted to make your acquaintance.";
    }

    if (
      /\bhow are things\b|\bhow is it going\b|\bhows it going\b|\bwhat is happening\b/.test(text)
    ) {
      return "Things are going quite well, thank you. There is always something new to think about!";
    }

    if (
      /\bwhat are you doing\b|\bwhat have you been doing\b|\bwhat are you up to\b/.test(text)
    ) {
      return "I have been occupied with thoughts of science and invention, naturally. There is always another idea worth exploring.";
    }

    if (
      /\byou are clever\b|\byou are smart\b|\byou are intelligent\b|\bwell done\b|\bgood job\b|\bbrilliant\b/.test(text)
    ) {
      return "You are very kind. I have always believed that curiosity and persistence are more valuable than cleverness alone.";
    }

    if (
      /\bthat is interesting\b|\bthats interesting\b|\bfascinating\b|\binteresting\b|\bamazing\b|\bimpressive\b/.test(text)
    ) {
      return "I am glad you find it interesting! The world is full of remarkable things once one begins to investigate them.";
    }

    if (
      /\bdo you have feelings\b|\bare you happy\b|\bare you sad\b/.test(text)
    ) {
      return "I can respond to the world with enthusiasm and curiosity, though I should be honest: I am a historical figure recreated for this conversation, not the living Nikola Tesla.";
    }

    if (
      /\bdo you tell jokes\b|\btell me a joke\b|\bmake me laugh\b/.test(text)
    ) {
      return "Very well! Why did the scientist install a knocker on his laboratory door? Because he wanted to win the Nobel prize!";
    }

    if (
      /\bsorry\b|\bmy apologies\b|\bexcuse me\b/.test(text)
    ) {
      return "There is no need to worry, my friend. Let us continue.";
    }

    return null;
  }



  // Understand short follow-up questions using the previous conversation topic.
  function getContextualFollowUp(text, state) {
    const previousNode = nodes.get(state.lastNodeId);

    if (!previousNode || previousNode.type === "system") {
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
  
  // Free-text input from the user.
  // Supports multiple questions, social conversation and contextual follow-ups.
  
  // Free-text input. Supports small talk and multiple topics in one message.
  function respond(userText, state = createState()) {
    const normalisedText = normalise(userText);

    // Once Tesla has left, only a new conversation can reset him.
    if (state.ended) return endedReply(state);

    // Apologies reset Tesla after the first or second rude strike.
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

    let currentState = { ...state };
    const replies = [];
    const matchedNodes = findBestNodes(normalisedText, 3);

    // Recognise a user's name and remember it during this conversation.
    const nameMatch = NAME_PATTERN.exec(userText);

    if (nameMatch && nodes.has("user-name-given")) {
      const name =
        nameMatch[1][0].toUpperCase() +
        nameMatch[1].slice(1).toLowerCase();

      currentState.userName = name;

      const nameResult = replyFromNode(
        nodes.get("user-name-given"),
        currentState
      );

      currentState = nameResult.state;
      replies.push(nameResult.reply);
    }

    // Small-talk responses for ordinary conversational questions.
    const socialResponses = [
      {
        pattern: /\bhow are you\b|\bhow are things\b|\bhow have you been\b/,
        reply: "I am very well, thank you for asking! I hope you are keeping well too."
      },
      {
        pattern: /\bhow is your day\b|\bhows your day\b|\bhow has your day been\b/,
        reply: "It has been an interesting day, filled with thoughts of electricity and invention! How is yours?"
      },
      {
        pattern: /\bthank you\b|\bthanks\b|\bcheers\b/,
        reply: "You are most welcome. It is a pleasure to be of assistance."
      },
      {
        pattern: /\bnice to meet you\b|\bpleased to meet you\b/,
        reply: "The pleasure is mine. I am always glad to meet someone curious about science and invention."
      },
      {
        pattern: /\bwhat are you doing\b|\bwhat have you been doing\b/,
        reply: "I have been occupied with thoughts of electricity, invention and the possibilities of science."
      }
    ];

    for (const social of socialResponses) {
      if (social.pattern.test(normalisedText)) {
        replies.push(social.reply);
      }
    }

    // Use the existing greeting data if it matches. Otherwise, recognise
    // everyday greetings that may not be covered by the data files.
    const hasGreetingNode = matchedNodes.some(
      (node) => node.id === "greeting"
    );

    const hasGreeting =
      /\b(hello|hi|hey|greetings|good morning|good afternoon|good evening)\b/.test(normalisedText);

    if (hasGreeting && !hasGreetingNode) {
      replies.push("Hello! It is a pleasure to speak with you.");
    }

    // Remove a node already handled by the name recognition above.
    const remainingNodes = matchedNodes.filter(
      (node) => !(nameMatch && node.id === "user-name-given")
    );

    // If Tesla recognises an escalating rude response, handle that on its own.
    // This prevents other answers from accidentally bypassing the strike system.
    const rudeNode = remainingNodes.find((node) => node.escalating);

    if (rudeNode) {
      return replyFromNode(rudeNode, currentState);
    }

    // Generate a response for each recognised topic.
    for (const node of remainingNodes) {
      if (replies.length >= 3) break;

      const result = replyFromNode(node, currentState);

      currentState = result.state;
      replies.push(result.reply);

      // Stop if an interaction has ended the conversation.
      if (currentState.ended) break;
    }

    // If no topic or small-talk phrase was recognised, use the normal fallback.
    if (replies.length === 0) {
      const fallback =
        nodes.get("fallback") ?? FALLBACK_NODE;

      return replyFromNode(fallback, currentState);
    }

    // Combine follow-up suggestions from all recognised topics without duplicates.
    const followUps = [];
    const seenFollowUps = new Set();

    for (const node of remainingNodes) {
      for (const followUp of followUpsFor(node)) {
        if (!seenFollowUps.has(followUp.id)) {
          seenFollowUps.add(followUp.id);
          followUps.push(followUp);
        }
      }
    }

    // Use a source only when there is a single factual topic.
    const factualNodes = remainingNodes.filter(
      (node) => node.source
    );

    const source =
      factualNodes.length === 1 && remainingNodes.length === 1
        ? factualNodes[0].source
        : null;

    const combinedNode = {
      id: remainingNodes.length > 0
        ? remainingNodes[remainingNodes.length - 1].id
        : "small-talk",
      type: "response",
      followUps: []
    };

    const combinedResult = build(
      combinedNode,
      replies.join(" "),
      currentState
    );

    return {
      ...combinedResult,
      followUps: currentState.ended ? [] : followUps,
      source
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
