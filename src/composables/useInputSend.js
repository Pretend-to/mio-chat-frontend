import { computed } from "vue";
import { client, config } from "@/lib/runtime.js";
import { useContactorsStore } from "@/stores/contactorsStore.js";

export function useInputSend({
  textareaRef,
  activeContactor,
  // 回复目标由 InputEditor 的应用状态持有（insertReplyBadge / clearReplyTarget）。
  // 绝不再从可编辑 DOM 里读取 .reply-badge，否则粘贴/DOM 注入即可伪造引用。
  replyTargetId,
  pendingImageFiles,
  compressAndUploadImage,
  clearDraft,
  adjustTextareaHeight,
  getSafeText,
  availableCommands,
  wrapText,
  ElMessage,
  emit,
  clearReplyTarget,
}) {
  const contactorsStore = useContactorsStore();
  const hasInput = () => {
    if (!textareaRef.value) return false;
    const clone = textareaRef.value.cloneNode(true);
    clone
      .querySelectorAll(".command-badge, .reply-badge")
      .forEach((b) => b.remove());
    const hasText = clone.innerText.trim().length > 0;
    const hasImage = textareaRef.value.querySelector("img") !== null;
    const hasCommand =
      textareaRef.value.querySelector(".command-badge") !== null;
    return hasText || hasImage || hasCommand;
  };

  const isUploading = computed(() => {
    return activeContactor.value?.messageChain.some(
      (m) => m.status === "uploading",
    );
  });

  const presend = (focusInput = true) => {
    if (!textareaRef.value) return null;
    if (focusInput) {
      textareaRef.value.focus();
    }
    const images = textareaRef.value.querySelectorAll("img");
    const ImageSrcs = Array.from(images).map((img) => img.src);

    let msg = "";
    let isCommand = false;
    let openaiCmdElements = [];
    // 业务元数据只从应用状态取；DOM 里出现的 .reply-badge 一律视为不可信展示层。
    const repliedTargetId =
      replyTargetId && typeof replyTargetId === "object"
        ? replyTargetId.value
        : null;

    const clone = textareaRef.value.cloneNode(true);
    clone.querySelectorAll(".reply-badge").forEach((b) => b.remove());
    clone.querySelectorAll(".command-badge").forEach((b) => {
      const type = b.getAttribute("data-type");
      const preset =
        b.getAttribute("data-preset") ||
        b.getAttribute("data-label") ||
        b.innerText ||
        "";
      if (type === "mention") {
        const textNode = document.createTextNode(preset + " ");
        if (b.parentNode) {
          b.parentNode.replaceChild(textNode, b);
        }
      } else {
        b.remove();
      }
    });
    const remainingText = getSafeText(clone.innerText).trim();
    msg = remainingText;

    const badges = textareaRef.value.querySelectorAll(".command-badge");
    if (badges.length > 0) {
      if (activeContactor.value.platform === "onebot") {
        const badge = badges[0];
        const preset = badge.getAttribute("data-preset");
        if (preset.includes("{xxx}")) {
          msg = preset.replace("{xxx}", remainingText);
        } else {
          msg = remainingText ? `${preset} ${remainingText}` : preset;
        }
        isCommand = true;
      } else if (activeContactor.value.platform === "agent") {
        const badge = badges[0];
        const type = badge.getAttribute("data-type");
        const preset = badge.getAttribute("data-preset");
        if (type === "channel_slash") {
          msg = remainingText ? `${preset} ${remainingText}` : preset;
          isCommand = true;
        } else {
          badges.forEach((b) => {
            const bPreset = b.getAttribute("data-preset");
            const bType = b.getAttribute("data-type");
            const bLabel = b.getAttribute("data-label") || bPreset;
            if (bType === "tool") {
              openaiCmdElements.push({
                type: "prompt_hint",
                data: {
                  subtype: "tool",
                  name: bLabel,
                  prompt: `please call tool ${bPreset}`,
                },
              });
            } else if (bType === "skill") {
              openaiCmdElements.push({
                type: "prompt_hint",
                data: {
                  subtype: "skill",
                  name: bLabel,
                  prompt: `please use skill ${bPreset}`,
                },
              });
            }
          });
        }
      } else if (
        activeContactor.value.platform === "openai" ||
        activeContactor.value.platform === "group"
      ) {
        let hasConfigChanged = false;
        // 本次发送要求开启的工具全名。群聊里 activeContactor 是群对象，
        // 而实际推理用的是 member.options —— 写在群上完全不生效，
        // 必须另行收集再落到被唤起的成员身上（见 sendGroupCompletions）。
        const enabledToolNames = new Set();
        badges.forEach((badge) => {
          const preset = badge.getAttribute("data-preset");
          const type = badge.getAttribute("data-type");
          const label = badge.getAttribute("data-label") || preset;

          if (type === "tool") {
            if (!activeContactor.value.options)
              activeContactor.value.options = {};
            if (!activeContactor.value.options.toolCallSettings)
              activeContactor.value.options.toolCallSettings = {};
            if (
              !Array.isArray(
                activeContactor.value.options.toolCallSettings.tools,
              )
            )
              activeContactor.value.options.toolCallSettings.tools = [];
            if (
              !activeContactor.value.options.toolCallSettings.tools.includes(
                preset,
              )
            ) {
              activeContactor.value.options.toolCallSettings.tools.push(preset);
              enabledToolNames.add(preset);
              hasConfigChanged = true;
            }
            openaiCmdElements.push({
              type: "prompt_hint",
              data: {
                subtype: "tool",
                name: label,
                prompt: `please call tool ${preset}`,
              },
            });
          } else if (type === "skill") {
            let skillToolFullNames = [];
            let terminalToolFullNames = [];
            if (
              typeof config.llmTools === "object" &&
              config.llmTools !== null
            ) {
              Object.keys(config.llmTools).forEach((pName) => {
                const pTools = config.llmTools[pName];
                if (pTools && typeof pTools === "object") {
                  const isTerminal = pName.toLowerCase().includes("terminal");
                  Object.keys(pTools).forEach((tName) => {
                    if (
                      tName.toLowerCase() === "skill" ||
                      tName.toLowerCase().startsWith("skill_mid_")
                    ) {
                      skillToolFullNames.push(tName);
                    }
                    if (isTerminal) {
                      terminalToolFullNames.push(tName);
                    }
                  });
                }
              });
            }

            if (!activeContactor.value.options)
              activeContactor.value.options = {};
            if (!activeContactor.value.options.toolCallSettings)
              activeContactor.value.options.toolCallSettings = {};
            if (
              !Array.isArray(
                activeContactor.value.options.toolCallSettings.tools,
              )
            )
              activeContactor.value.options.toolCallSettings.tools = [];

            skillToolFullNames.forEach((stName) => {
              if (
                !activeContactor.value.options.toolCallSettings.tools.includes(
                  stName,
                )
              ) {
                activeContactor.value.options.toolCallSettings.tools.push(
                  stName,
                );
                enabledToolNames.add(stName);
                hasConfigChanged = true;
              }
            });

            if (skillToolFullNames.length > 0) {
              terminalToolFullNames.forEach((ttName) => {
                if (
                  !activeContactor.value.options.toolCallSettings.tools.includes(
                    ttName,
                  )
                ) {
                  activeContactor.value.options.toolCallSettings.tools.push(
                    ttName,
                  );
                  enabledToolNames.add(ttName);
                  hasConfigChanged = true;
                }
              });
            }

            openaiCmdElements.push({
              type: "prompt_hint",
              data: {
                subtype: "skill",
                name: label,
                prompt: `please call skill tool 2 load ${preset} skill`,
              },
            });
          } else if (type === "plugin") {
            const toolNamesAttr = badge.getAttribute("data-tool-names");
            const toolNames = JSON.parse(toolNamesAttr || "[]");
            if (!activeContactor.value.options)
              activeContactor.value.options = {};
            if (!activeContactor.value.options.toolCallSettings)
              activeContactor.value.options.toolCallSettings = {};
            if (
              !Array.isArray(
                activeContactor.value.options.toolCallSettings.tools,
              )
            )
              activeContactor.value.options.toolCallSettings.tools = [];
            toolNames.forEach((tName) => {
              if (
                !activeContactor.value.options.toolCallSettings.tools.includes(
                  tName,
                )
              ) {
                activeContactor.value.options.toolCallSettings.tools.push(
                  tName,
                );
                enabledToolNames.add(tName);
                hasConfigChanged = true;
              }
            });
            openaiCmdElements.push({
              type: "prompt_hint",
              data: {
                subtype: "plugin",
                name: label,
                prompt: "",
              },
            });
          }
        });

        // 群聊：上面那些写入落在群对象上，推理时读的却是 member.options，
        // 等于没生效。把工具名随消息带下去，由 sendGroupCompletions 在确定了
        // 本轮要唤起哪些成员之后，替这些成员补开对应的工具/技能。
        if (
          activeContactor.value.platform === "group" &&
          enabledToolNames.size > 0 &&
          openaiCmdElements.length > 0
        ) {
          openaiCmdElements[0].data.enableTools = [...enabledToolNames];
        }

        if (hasConfigChanged) {
          client.setLocalStorage();
        }
        msg = remainingText;
        isCommand = true;
      }
    } else {
      msg = remainingText;
      if (activeContactor.value.platform === "onebot") {
        availableCommands.value.forEach((cmd) => {
          const slashLabel = `/${cmd.label}`;
          const slashValue = `/${cmd.value}`;
          if (msg.startsWith(slashLabel)) {
            msg = msg.replace(slashLabel, cmd.preset);
            isCommand = true;
          } else if (msg.startsWith(slashValue)) {
            msg = msg.replace(slashValue, cmd.preset);
            isCommand = true;
          }
        });
      }
    }

    const wrappedMessage =
      activeContactor.value.platform === "onebot" && !isCommand
        ? wrapText(msg)
        : msg;
    textareaRef.value.innerHTML = "";
    adjustTextareaHeight();
    const container = activeContactor.value.getBaseUserContainer();

    if (openaiCmdElements.length > 0) {
      openaiCmdElements.forEach((elm) => {
        container.content.push(elm);
      });
    }

    if (wrappedMessage.trim()) {
      container.content.push({
        type: "text",
        data: { text: wrappedMessage },
      });
    }
    ImageSrcs.forEach((imgUrl) => {
      container.content.unshift({
        type: "image",
        data: { file: imgUrl },
      });
    });
    if (repliedTargetId) {
      // 目标必须真实存在于当前联系人的本地链表中，否则整条引用丢弃。
      // 服务端同样会再校验一次，这里只是不让明显伪造的东西离开浏览器。
      const repliedMsg = (activeContactor.value?.messageChain || []).find(
        (m) => m && String(m.id) === String(repliedTargetId),
      );
      if (!repliedMsg) {
        ElMessage?.warning?.("引用的消息已失效，已取消引用");
      } else {
        container.content.push({
          type: "reply",
          data: { id: repliedMsg.id },
        });
        let plainText = "";
        if (Array.isArray(repliedMsg.content)) {
          repliedMsg.content.forEach((elm) => {
            if (elm.type === "text") {
              plainText += elm.data.text + "\n";
            } else if (elm.type === "image") {
              plainText += "[图片]\n";
            } else if (elm.type === "file") {
              plainText += "[文件]\n";
            }
          });
        } else if (typeof repliedMsg.content === "string") {
          plainText = repliedMsg.content;
        }
        if (plainText.trim()) {
          container.content.push({
            type: "prompt_hint",
            data: {
              subtype: "reply",
              prompt: `[引用消息]\n${plainText.trim()}\n`,
            },
          });
        }
      }
    }
    // 本次发送已经消费掉引用意图；无论是否存在都清空，避免下一条误带引用。
    if (typeof clearReplyTarget === "function") clearReplyTarget();
    return container;
  };
  const send = async (focusInput = true) => {
    if (!hasInput()) return;
    emit("toButtom");

    const shouldFocus = typeof focusInput === "boolean" ? focusInput : true;
    const container = presend(shouldFocus);
    if (!container) return;
    const localImageElements = container.content.filter(
      (elm) => elm.type === "image" && elm.data.file.startsWith("blob:"),
    );
    const hasLocalImages = localImageElements.length > 0;
    container.status = hasLocalImages ? "uploading" : "pending";
    contactorsStore.applyMessageEvent({
      type: "message.upsert",
      contactorId: activeContactor.value.id,
      message: container,
    });
    clearDraft();
    emit("stroge");
    emit("toButtom");

    if (hasLocalImages) {
      try {
        const uploadPromises = localImageElements.map(async (elm) => {
          const localUrl = elm.data.file;
          const fileObj = pendingImageFiles.get(localUrl);
          if (!fileObj) {
            throw new Error("找不到本地图片缓存文件");
          }

          const remoteUrl = await compressAndUploadImage(fileObj);

          await new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve();
            img.onerror = () => resolve();
            img.src = remoteUrl;
          });

          pendingImageFiles.delete(localUrl);
          elm.data.file = remoteUrl;
        });

        await Promise.all(uploadPromises);

        const msgInChain = activeContactor.value.messageChain.find(
          (m) => m.id === container.id,
        );
        if (msgInChain) {
          contactorsStore.applyMessageEvent({
            type: "message.patch",
            contactorId: activeContactor.value.id,
            messageId: msgInChain.id,
            patch: { status: "pending" },
          });
        }
        container.status = "pending";
        emit("stroge");

        await activeContactor.value.webSend(container);
      } catch (error) {
        console.error("图片上传失败:", error);
        ElMessage.error(error.message || "图片上传失败");
        const msgInChain = activeContactor.value.messageChain.find(
          (m) => m.id === container.id,
        );
        if (msgInChain) {
          contactorsStore.applyMessageEvent({
            type: "message.patch",
            contactorId: activeContactor.value.id,
            messageId: msgInChain.id,
            patch: { status: "failed" },
          });
        }
        container.status = "failed";
        emit("stroge");
      }
    } else {
      try {
        await activeContactor.value.webSend(container);
      } catch {
        // Handled inside sendMessage
      }
    }
  };

  return {
    hasInput,
    isUploading,
    presend,
    send,
  };
}
