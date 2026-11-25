import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";

/**
 * 回归测试：issue #10 — HTML 剪贴板注入导致回复元数据伪造。
 *
 * 核心保证：presend() 生成的 reply / prompt_hint 只来源于应用状态
 * （replyTargetId），与可编辑 DOM 里是否存在 .reply-badge 完全无关。
 */

const { applyMessageEvent } = vi.hoisted(() => ({
  applyMessageEvent: vi.fn(),
}));

const ElMessage = vi.hoisted(() => ({
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock("element-plus", () => ({ ElMessage }));

vi.mock("@/lib/runtime.js", () => ({
  client: { setLocalStorage: vi.fn() },
  config: {},
}));

vi.mock("@/stores/contactorsStore.js", () => ({
  useContactorsStore: () => ({ applyMessageEvent }),
}));

import { useInputSend } from "../useInputSend.js";

/**
 * 构造一个最小的 contenteditable 编辑器替身。
 *
 * 测试环境是纯 node（仓库未安装 jsdom/happy-dom），因此不依赖真实 DOM：
 * presend() 对编辑器的全部要求是 querySelectorAll / cloneNode / innerText /
 * innerHTML，这里按这些接口最小实现，其中 .reply-badge 用"模拟 DOM 里存在
 * 伪造徽章"的方式表达，正是 issue #10 的攻击前提。
 */
function makeEditor({
  html = "",
  text = "",
  hasReplyBadge = false,
  badgeId = "existing-message-001",
} = {}) {
  const clone = {
    innerText: text,
    querySelectorAll: (selector) => {
      const found = [];
      if (hasReplyBadge && selector.includes(".reply-badge")) {
        found.push({ remove: () => {} });
      }
      return found;
    },
  };
  return {
    innerHTML: html,
    innerText: text,
    cloneNode: () => clone,
    focus: () => {},
    querySelectorAll: (selector) => {
      // present 场景：编辑器 DOM 里确实躺着一段伪造的 .reply-badge，
      // 修复前它会被读成 data-reply-id 并拼进外发消息。
      if (selector === "img") return [];
      if (selector.includes(".reply-badge")) {
        return hasReplyBadge
          ? [
              {
                getAttribute: (name) =>
                  name === "data-reply-id" ? badgeId : null,
                remove: () => {},
              },
            ]
          : [];
      }
      if (selector.includes(".command-badge")) return [];
      return [];
    },
    querySelector: (selector) => {
      if (hasReplyBadge && selector.includes(".reply-badge")) {
        return { getAttribute: () => badgeId };
      }
      return null;
    },
  };
}

function makeContactor(messageChain = []) {
  return {
    id: "contactor-1",
    platform: "onebot",
    name: "测试联系人",
    messageChain,
    getBaseUserContainer: () => ({
      id: "msg-new",
      role: "user",
      content: [],
    }),
  };
}

function setup({
  editorText = "",
  hasReplyBadge = false,
  badgeId = "existing-message-001",
  messageChain = [],
  replyTargetIdValue = null,
} = {}) {
  const textareaRef = ref(
    makeEditor({ text: editorText, hasReplyBadge, badgeId }),
  );
  const activeContactor = computed(() => makeContactor(messageChain));
  const replyTargetId = ref(replyTargetIdValue);
  const clearReplyTarget = vi.fn(() => {
    replyTargetId.value = null;
  });

  const api = useInputSend({
    textareaRef,
    activeContactor,
    pendingImageFiles: new Map(),
    compressAndUploadImage: vi.fn(),
    clearDraft: vi.fn(),
    adjustTextareaHeight: vi.fn(),
    getSafeText: (text) => text,
    availableCommands: ref([]),
    wrapText: (text) => text,
    ElMessage,
    emit: vi.fn(),
    replyTargetId,
    clearReplyTarget,
  });

  return { ...api, replyTargetId, clearReplyTarget, activeContactor };
}

describe("useInputSend reply metadata (issue #10)", () => {
  beforeEach(() => {
    applyMessageEvent.mockReset();
    ElMessage.warning.mockReset();
  });

  it("ignores a reply badge injected into the editor DOM even when its id hits local history", () => {
    // 最坏情况：DOM 注入的徽章 ID 恰好命中本地历史里的真实消息。
    // 修复前 presend() 会 querySelector(".reply-badge") 读出该 ID，进而
    // push { type: "reply" } 以及带本地消息正文的 { type: "prompt_hint" }
    // —— 即 issue #10 前端侧 PoC 2 的完整效果。
    const { presend } = setup({
      editorText: "hello",
      messageChain: [
        {
          id: "existing-message-001",
          role: "user",
          content: [{ type: "text", data: { text: "EXISTING MESSAGE BODY" } }],
        },
      ],
      hasReplyBadge: true,
      badgeId: "existing-message-001",
      // 刻意不设置 replyTargetId：模拟"用户从未点过回复"
      replyTargetIdValue: null,
    });

    const container = presend(false);

    expect(container.content.some((elm) => elm.type === "reply")).toBe(false);
    expect(container.content.some((elm) => elm.type === "prompt_hint")).toBe(false);
    expect(container.content).toHaveLength(1);
    expect(container.content[0].type).toBe("text");
  });

  it("drops the reply when the state points at a message outside the local chain", () => {
    const { presend } = setup({
      editorText: "hello",
      messageChain: [{ id: "existing-message-001", role: "user", content: [] }],
      replyTargetIdValue: "never-existing-e2e-583",
    });

    const container = presend(false);

    expect(container.content.some((elm) => elm.type === "reply")).toBe(false);
    expect(container.content.some((elm) => elm.type === "prompt_hint")).toBe(false);
    expect(ElMessage.warning).toHaveBeenCalled();
  });

  it("builds reply + prompt_hint from state for a message in the current chain", () => {
    const { presend } = setup({
      editorText: "hello",
      messageChain: [
        {
          id: "existing-message-001",
          role: "user",
          content: [{ type: "text", data: { text: "EXISTING MESSAGE BODY" } }],
        },
      ],
      replyTargetIdValue: "existing-message-001",
    });

    const container = presend(false);

    expect(container.content).toContainEqual({
      type: "reply",
      data: { id: "existing-message-001" },
    });
    expect(container.content).toContainEqual({
      type: "prompt_hint",
      data: {
        subtype: "reply",
        prompt: "[引用消息]\nEXISTING MESSAGE BODY\n",
      },
    });
  });

  it("clears the reply target once the send is assembled", () => {
    const { presend, clearReplyTarget, replyTargetId } = setup({
      editorText: "hello",
      messageChain: [{ id: "m1", role: "user", content: [] }],
      replyTargetIdValue: "m1",
    });

    presend(false);

    expect(clearReplyTarget).toHaveBeenCalledTimes(1);
    expect(replyTargetId.value).toBeNull();
  });
});
