import assert from "node:assert/strict";
import { openAiConversationScopeId } from "./request-meta.js";

assert.equal(openAiConversationScopeId({ "openai/session": "chat-123" }), "chat-123");
assert.equal(openAiConversationScopeId({ "openai/session": "" }), undefined);
assert.equal(openAiConversationScopeId({ "openai/session": 123 }), undefined);
assert.equal(openAiConversationScopeId(undefined), undefined);
