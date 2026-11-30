import localforage from "localforage";
// reactive import removed — state is now managed in Pinia store
import { debounce } from "../utils/tools.js";
import UploadWorker from "../worker/fileUpload.js?worker";
// 浏览器指纹生成
const getBrowserFingerprint = () => {
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.textBaseline = "top";
    ctx.font = "14px Arial";
    ctx.fillText("MioChat", 2, 15);
    const canvasData = canvas.toDataURL();
    const info = [
      navigator.userAgent,
      navigator.language,
      screen.width + "x" + screen.height,
      new Date().getTimezoneOffset(),
      canvasData.substring(30, 80),
    ].join("|");
    let hash = 0;
    for (let i = 0; i < info.length; i++) {
      hash = (hash << 5) - hash + info.charCodeAt(i);
      hash |= 0;
    }
    return "F-" + Math.abs(hash).toString(16);
  } catch (e) {
    return "F-fallback";
  }
};

const fingerprint = getBrowserFingerprint();
import EventEmitter from "./event.js";
import Socket from "./websocket.js";
import { getActivePinia } from "pinia";
import { useContactorsStore } from "@/stores/contactorsStore.js";
import { useConfigStore } from "@/stores/configStore.js";
import { useConnectionStore } from "@/stores/connectionStore.js";
import { gateway } from "@/lib/gateway.js";
import { getClientSettings, getLocalPresetById } from "@/lib/clientSettings.js";

// Safe accessor: returns null if called before app.use(pinia)
function getStore(storeName = "contactors") {
  if (!getActivePinia()) return null;
  if (storeName === "config") return useConfigStore();
  if (storeName === "connection") return useConnectionStore();
  return useContactorsStore();
}

// Configure localforage
localforage.config({
  name: "mio-chat",
});

import { ref } from "vue";

export default class Client extends EventEmitter {
  constructor(config) {
    super();
    this.inited = false;
    this.id = null; // Loaded from storage
    this.code = null; // Loaded from storage
    this.isConnected = false; // Dynamic
    this.isConnecting = false; // Dynamic
    this.socket = null; // Dynamic
    this.qq = null; // Web
    this.bot_qq = null; // Web
    this.onPhone = null; // Dynamic
    this.config = config; // Parameter
    this._bootId = null; // 后端进程启动标识（上次登录时记录），用于检测服务器重启

    // 同步从 localStorage 读取预缓存的 profile，保证首屏渲染 0 延迟防闪烁
    let initialAvatar = null;
    let initialName = "user";
    let initialTitle = "Mio";
    try {
      const cached = localStorage.getItem("client_settings_profile");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.avatar !== undefined) initialAvatar = parsed.avatar;
        if (parsed.name) initialName = parsed.name;
        if (parsed.title) initialTitle = parsed.title;
      }
    } catch (e) {}

    this._avatarRef = ref(initialAvatar);
    this._nameRef = ref(initialName);
    this._titleRef = ref(initialTitle);

    this.saveNow = this._setLocalStorage.bind(this); // 立即持久化元数据
    this.setLocalStorage = debounce(this.saveNow, 500); // 防抖版本持久化元数据
    this.saveContactorMessagesNow = this._saveContactorMessagesNow.bind(this);

    // 按会话维度的写入队列。
    // 原先这里是全局 debounce：300ms 内不同会话的落盘会互相顶掉，只写最后一个
    // （长期表现就是"总有些消息没被持久化"）。改成集合 + 统一冲刷。
    this._pendingMessageSaves = new Set();
    this._messageSaveTimer = null;
    this._messageSavePromise = Promise.resolve();
    this.saveContactorMessages = (contactorId) => {
      if (!contactorId) return;
      this._pendingMessageSaves.add(contactorId);
      clearTimeout(this._messageSaveTimer);
      this._messageSaveTimer = setTimeout(() => {
        void this.flushContactorMessages().catch((error) => {
          console.error("保存会话消息失败:", error);
        });
      }, 300);
    };
    /** 立刻写出所有待落盘的会话消息（离开页面 / 切后台前调用） */
    this.flushContactorMessages = () => {
      clearTimeout(this._messageSaveTimer);
      this._messageSaveTimer = null;
      const ids = [...this._pendingMessageSaves];
      this._pendingMessageSaves.clear();
      if (ids.length) {
        // Serialize batches so an older delayed write cannot overwrite a newer
        // completion after its ACK has already been sent.
        this._messageSavePromise = this._messageSavePromise
          .catch(() => {})
          .then(() => Promise.all(ids.map((id) => this.saveContactorMessagesNow(id))));
      }
      return this._messageSavePromise;
    };

    /**
     * 回到前台 / 重连后重新对齐当前会话的流。
     * 移动端切走时 socket 与计时器会被挂起，回来时流就停在断点上（只有刷新才补全）——
     * 这里复用既有的 enter_chat：服务端会把 streamCache 的快照回放一遍，前端自然补齐。
     */
    this.resyncActiveChat = () => {
      const contactorId = this.socket?.activeContactorId;
      if (!contactorId || !this.socket?.available) return;
      this.socket.enterChat(contactorId);
    };

    // 移动端（尤其 iOS PWA）切后台常被系统直接回收，页面事件都不给。
    // 所以在隐藏/离开时立刻冲刷，避免防抖窗口里的消息丢掉；回来时重新对齐会话流。
    if (typeof document !== "undefined") {
      const flush = () => {
        this.flushContactorMessages();
        this.saveNow();
      };
      document.addEventListener("pagehide", flush);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          flush();
        } else {
          this.resyncActiveChat();
        }
      });
    }

    // 意外断连重连成功后同样要对齐一次
    this.on("connection_restored", () => {
      this.resyncActiveChat();
      gateway.recoverPendingAdjustments();
    });
  }

  get avatar() {
    const store = getStore("config");
    return store ? store.userProfile.avatar : this._avatarRef.value;
  }
  set avatar(val) {
    this._avatarRef.value = val;
    const store = getStore("config");
    if (store) store.updateUserProfile({ avatar: val });
  }

  get name() {
    const store = getStore("config");
    return store ? store.userProfile.name : this._nameRef.value;
  }
  set name(val) {
    this._nameRef.value = val;
    const store = getStore("config");
    if (store) store.updateUserProfile({ name: val });
  }

  get title() {
    const store = getStore("config");
    return store ? store.userProfile.title : this._titleRef.value;
  }
  set title(val) {
    this._titleRef.value = val;
    const store = getStore("config");
    if (store) store.updateUserProfile({ title: val });
  }

  get contactList() {
    try {
      const store = getStore();
      if (!store) return [];
      return Object.values(store.contactors);
    } catch {
      return [];
    }
  }

  set contactList(val) {
    // Read-only proxy to store
  }

  /**
   * Prepare initialization
   * @returns {object} Initialization information
   */
  async preInit() {
    const localBaseInfo = this.config.getBaseConfig();
    let baseInfoPromise;
    if (Object.keys(localBaseInfo).length === 0) {
      baseInfoPromise = this.loadOriginBaseInfo();
    } else {
      this.loadBaseInfo(localBaseInfo);
      baseInfoPromise = this.loadOriginBaseInfo();
    }

    // Only credentials, contact metadata and the previous boot id gate reconnect.
    // Base info, profile settings and message shards can hydrate in parallel.
    const [localStorage, storedBootId] = await Promise.all([
      this.getLocalStorage(),
      localforage.getItem("mio_boot_id").catch(() => null),
    ]);
    if (localStorage) {
      await this.loadLocalStorage(localStorage, { hydrateMessages: false });
    }
    this._bootId = storedBootId || null;

    this.inited = true;
    this.emit("loaded");

    this._backgroundInitPromise = Promise.allSettled([
      baseInfoPromise,
      this.loadClientSettings(),
    ]);
  }

  async genDefaultConctor(info) {
    if (info.onebot_enabled) {
      // Create default OneBot contactor
      const onebotConfig = {
        id: this.genFakeId(),
        name: "OneBot",
        namePolicy: 1,
        avatarPolicy: 1,
        avatar:
          typeof this.bot_qq === "string" &&
          (this.bot_qq.startsWith("http") || this.bot_qq.startsWith("/"))
            ? this.bot_qq
            : `/p/qava?q=${this.bot_qq ?? 1099834705}`,
        title: "云崽",
        priority: 0,
        options: {},
        lastUpdate: -Infinity,
      };
      this.addConcator("onebot", onebotConfig);
    }

    // 如果后端传回了推荐预设，则直接加载这些预设
    if (info.recommendedPresets && info.recommendedPresets.length > 0) {
      console.log("加载推荐预设:", info.recommendedPresets.length);
      info.recommendedPresets.forEach((preset) => {
        // 使用 mergeOptions 处理预设数据，确保工具名等被正确解析
        // 注意：mergeOptions 是 FriendList 里的方法，我们这里需要一个通用的合并逻辑
        // 或者简单地在 client 里实现一个基础合并
        const options = this.config.getLLMDefaultConfig();

        if (preset.history) options.presetSettings.history = preset.history;
        if (preset.opening) options.presetSettings.opening = preset.opening;

        // 处理工具映射 (short name -> full name)
        if (preset.tools?.length > 0) {
          const resolvedTools = [];
          const allPluginTools = Object.values(this.config.llmTools || {});
          for (const shortName of preset.tools) {
            let found = false;
            for (const pluginTools of allPluginTools) {
              if (!pluginTools || typeof pluginTools !== "object") continue;
              const fullName = Object.keys(pluginTools).find(
                (name) =>
                  name === shortName || name.startsWith(shortName + "_mid_"),
              );
              if (fullName) {
                resolvedTools.push(fullName);
                found = true;
                break;
              }
            }
            if (found) continue;
            // 如果没找到，退而求其次直接放入（可能此时 llmTools 还没加载完）
            resolvedTools.push(shortName);
          }
          options.toolCallSettings.tools = resolvedTools;
        }

        const contactorConfig = {
          id: this.genFakeId(),
          name: preset.name,
          avatar: preset.avatar || "/static/icons/512x512.png",
          namePolicy: 1,
          avatarPolicy: 1,
          title: preset.name === "系统配置专家" ? "setting" : "chat",
          priority: 1, // 默认不置顶
          lastUpdate: -Infinity,
          options,
        };

        this.addConcator("openai", contactorConfig);
      });
    } else {
      // 后备方案：检查用户是否设置了默认本地预设
      const defaultPresetId = this._clientSettings?.agentDefault?.presetId;
      if (defaultPresetId) {
        try {
          const preset = await getLocalPresetById(defaultPresetId);
          if (preset) {
            // 将 preset 转为 contactor 格式（复用 FriendList 的 mergeOptions 逻辑简化版）
            const options = this.config.getLLMDefaultConfig();
            if (preset.model) options.base.model = preset.model;
            if (preset.tools?.length) {
              options.toolCallSettings.tools = preset.tools;
            }
            if (preset.history) options.presetSettings.history = preset.history;
            if (preset.opening) options.presetSettings.opening = preset.opening;

            this.addConcator("openai", {
              id: this.genFakeId(),
              name: preset.name,
              avatar: preset.avatar || "/static/icons/512x512.png",
              namePolicy:
                preset.namePolicy !== undefined ? preset.namePolicy : 1,
              avatarPolicy:
                preset.avatarPolicy !== undefined
                  ? preset.avatarPolicy
                  : preset.avatar
                    ? 1
                    : 0,
              title: "chat",
              priority: 1,
              lastUpdate: -Infinity,
              options,
            });
            return;
          }
        } catch (e) {
          console.warn("[initOpenaiContactors] 加载默认预设失败:", e);
        }
      }

      // 最终后备：硬编码 MioBot
      const options = this.config.getLLMDefaultConfig();
      const LLMDefaultConfig = {
        id: this.genFakeId(),
        name: "MioBot",
        avatar: "/static/icons/512x512.png",
        namePolicy: 1,
        avatarPolicy: 1,
        title: "chat",
        priority: 1,
        lastUpdate: -Infinity,
        options,
      };
      this.addConcator("openai", LLMDefaultConfig);
    }
  }

  async addConcator(platform, config) {
    const store = getStore();
    if (!store) return null;
    const bot = store.addContactor(platform, config);
    return bot;
  }

  initContactor(_contactor) {
    // No-op: listeners are handled reactively in the store
  }

  async rmContactor(id) {
    const store = getStore();
    if (!store) return;

    const contactor = store.contactors[id];
    if (contactor) {
      try {
        const { taskAPI } = await import("./configApi.js");
        const res = await taskAPI.getTasks();
        const tasks = res?.data || [];
        const relatedTasks = tasks.filter(
          (t) =>
            t.preset === contactor.name ||
            t.preset === id ||
            t.contactorId === id,
        );

        if (relatedTasks.length > 0) {
          const { ElMessageBox } = await import("element-plus");
          try {
            await ElMessageBox.confirm(
              `当前 Agent 存在 ${relatedTasks.length} 个关联的定时任务，删除 Agent 将同步彻底删除这些后台任务。是否确定删除？`,
              "提示",
              {
                confirmButtonText: "确定删除",
                cancelButtonText: "取消",
                type: "warning",
              },
            );
          } catch (e) {
            // 用户取消了删除
            return;
          }
        }

        // 清理后台任务
        for (const task of relatedTasks) {
          console.log(
            `[rmContactor] 发现关联定时任务: ${task.name} (${task.id})，正在同步删除...`,
          );
          await taskAPI.deleteTask(task.id);
        }
      } catch (err) {
        console.warn(
          "未获得定时任务清理权限或请求失败，跳过定时任务同步清理:",
          err.message,
        );
      }
    }

    store.removeContactor(id);
    this.setLocalStorage();
  }

  async loadOriginalContactors(shareId) {
    const path = `/api/share?id=${shareId}`;
    let contactor = null;
    try {
      const res = await fetch(path);
      const data = await res.json();
      if (data.code == 0) {
        contactor = data.data.contactor;
        contactor.firstMessageIndex = 0;
        // 检查是否已经存在
        if (!this.getContactor(contactor.id)) {
          this.addConcator(contactor.platform, contactor);
        }
        return contactor.id;
      } else {
        console.error("Failed to load original contactors:", data.message);
        return false;
      }
    } catch (error) {
      console.error("Failed to load original contactors:", error);
      return false;
    }
  }

  async shareContactor(id) {
    const uploadResult = await this.setOriginalContactor(id);
    if (uploadResult) {
      return uploadResult;
    } else {
      return null;
    }
  }

  async shareMessages(id, messageIds) {
    const contactor = this.getContactor(id);
    if (!contactor) return null;

    // Create a copy of the contactor with filtered messageChain
    const shadowContactor = { ...contactor };
    shadowContactor.messageChain = contactor.messageChain.filter((msg) =>
      messageIds.includes(msg.id),
    );

    const path = `/api/share/set`;
    const body = {
      contactor: shadowContactor,
    };
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.code == 0) {
        return data.data;
      }
    } catch (error) {
      console.error("Failed to share messages:", error);
      return null;
    }
  }

  async setOriginalContactor(id) {
    const path = `/api/share/set`;
    const body = {
      contactor: this.getContactor(id),
    };
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.code == 0) {
        return data.data;
      }
    } catch (error) {
      console.error("Failed to set original contactor:", error);
      return null;
    }
  }

  async reset() {
    localforage.clear();
    localStorage.clear();
    try {
      await this.resetCache();
    } catch (error) {
      console.error("Failed to reset cache:", error);
    }
    return true;
  }

  async resetCache() {
    try {
      // 2. Send a message to the active Service Worker to clear its cache
      if (navigator.serviceWorker.controller) {
        console.log(
          "Sending message to active Service Worker to clear cache...",
        );
        await new Promise((resolve, reject) => {
          const messageChannel = new MessageChannel();
          messageChannel.port1.onmessage = (event) => {
            if (event.data.type === "IDB_CACHE_CLEARED") {
              console.log("Service Worker cache cleared successfully.");
              resolve();
            } else if (event.data.type === "IDB_CACHE_CLEAR_FAILED") {
              console.error(
                "Service Worker cache clear failed:",
                event.data.error,
              );
              reject(event.data.error);
            } else {
              reject(new Error("Unknown message from Service Worker"));
            }
          };
          messageChannel.port1.onerror = (error) => {
            console.error("Message port error:", error);
            reject(error);
          };
          navigator.serviceWorker.controller.postMessage(
            { type: "CLEAR_IDB_CACHE" },
            [messageChannel.port2],
          );
        });
      } else {
        console.log(
          "No active Service Worker found. Skipping cache clear message.",
        );
      }

      // 1. Clear the Cache Storage API (if available)
      if (window.caches) {
        console.log("Clearing Cache Storage API...");
        const cacheNames = await caches.keys();
        await Promise.all(cacheNames.map((name) => caches.delete(name)));
      }

      // 2. Unregister all service workers
      const registrations = await navigator.serviceWorker.getRegistrations();
      if (registrations && registrations.length > 0) {
        console.log(
          `Found ${registrations.length} registered Service Workers, unregistering...`,
        );
        for (const registration of registrations) {
          // Use a for...of loop for cleaner async/await
          try {
            const unregistered = await registration.unregister();
            if (unregistered) {
              console.log(
                `Service Worker ${registration.scope} unregistered successfully`,
              );
            } else {
              console.warn(
                `Service Worker ${registration.scope} unregistration failed`,
              );
            }
          } catch (error) {
            console.error(
              `Failed to unregister Service Worker ${registration.scope}:`,
              error,
            );
            // We don't reject here, to attempt to unregister other SWs. Log it, though.
          }
        }
        console.log(
          "All Service Workers unregistration completed (with possible errors).",
        );
      } else {
        console.log("No registered Service Workers found.");
      }

      return true; // Indicate success
    } catch (error) {
      console.error("Error during cache reset:", error);
      throw error; // Re-throw the error to be caught by the caller
    }
  }

  everLogin() {
    if (typeof localStorage === "undefined") {
      return false;
    }
    try {
      const stroge = localStorage.getItem("everLogin");
      return Boolean(stroge);
    } catch {
      return false;
    }
  }

  setEverLogin() {
    if (typeof localStorage === "undefined") {
      return;
    }
    try {
      localStorage.setItem("everLogin", "true");
    } catch {}
  }

  async init() {
    await this.preInit();
    if (this.everLogin()) {
      console.log("Detected cache, attempting automatic reconnection");
      this.isConnected = false;
      this.isConnecting = true;
      this.emit("connection_connecting", true);
      const effectiveCode = this._getEffectiveCode();
      this.login(effectiveCode).catch(() => undefined);
    } else {
      console.log("Not logged in before, please login first");
    }

    // Socket setup is synchronous up to the handshake. Defer the heavier message
    // shard reads until after it has started so local history cannot delay online.
    setTimeout(() => {
      this.hydrateLocalMessages().catch((error) => {
        console.warn("[Client] 后台恢复本地消息失败:", error);
      });
    }, 0);
  }

  getContactors() {
    const store = getStore();
    if (!store) return [];
    return Object.values(store.contactors);
  }

  getContactor(id, onebotId = null) {
    const store = getStore();
    if (!store) return null;
    if (onebotId) {
      return Object.values(store.contactors).find(
        (item) => item.platform === "onebot",
      );
    } else {
      return store.contactors[id] || null;
    }
  }

  /**
   * 生成一个保证唯一的10位纯数字ID
   * 结合设备ID(this.id)、时间戳和随机数
   * @returns {string} 10位纯数字ID
   */
  genFakeId() {
    // 获取当前时间戳的后6位
    const timestamp = Date.now().toString().slice(-6);
    // 生成2位随机数
    const randomNum = Math.floor(Math.random() * 100)
      .toString()
      .padStart(4, "1");

    return randomNum + timestamp;
  }

  /**
   * Get user information from localStorage
   * @returns {object|false} User information or false if not found
   */
    /**
   * 获取当前生效的访问凭证（优先读取全局凭证单一事实源）
   */
  _getEffectiveCode() {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem("admin_code");
      if (stored) return stored;
    }
    return this.code || null;
  }

  async getLocalStorage() {
    const client = await localforage.getItem("client");
    if (client) {
      const localConfig =
        typeof client === "string" ? JSON.parse(client) : client;
      return localConfig;
    } else {
      // First-time user
      this.id = this.genFakeId();
      this.code = this._getEffectiveCode();
      return null;
    }
  }

  /**
   * Load user information from localStorage
   * @param {object} client User information
   */
  async loadLocalStorage(client, { hydrateMessages = true } = {}) {
    this.id = client.id || this.id || this.genFakeId();
    // 优先读取当前全局单一事实源，向后兼容 client.code
    this.code = this._getEffectiveCode() || client.code || null;

    const storedContactors = Array.isArray(client.contactList)
      ? client.contactList
      : [];
    const metadataContactors = storedContactors.map((item) => ({
      ...item,
      messageChain: [],
    }));
    this._pendingMessageHydrationSource = storedContactors;

    const store = getStore();
    if (!store) {
      // Pinia not ready yet — cache for replay once mounted
      this._pendingContactList = metadataContactors;
      return;
    }
    store.loadContactors(metadataContactors);
    if (hydrateMessages) {
      await this.hydrateLocalMessages();
    }
  }

  async hydrateLocalMessages() {
    const source = this._pendingMessageHydrationSource;
    if (!Array.isArray(source) || source.length === 0) return;

    const store = getStore();
    if (!store) return;
    this._pendingMessageHydrationSource = undefined;

    let needsMigration = false;
    await Promise.all(
      source.map(async (item) => {
        if (item.platform === "agent" || item.platform === "sub_agent") return;

        let messageChain = null;
        if (Array.isArray(item.messageChain) && item.messageChain.length > 0) {
          messageChain = item.messageChain;
          needsMigration = true;
          try {
            await localforage.setItem(
              `mio_msg_${item.id}`,
              JSON.stringify(messageChain),
            );
          } catch (error) {
            console.error(`[Client] 自动迁移会话 ${item.id} 消息失败:`, error);
          }
        } else {
          try {
            const splitRaw = await localforage.getItem(`mio_msg_${item.id}`);
            const splitChain =
              typeof splitRaw === "string" ? JSON.parse(splitRaw) : splitRaw;
            if (Array.isArray(splitChain)) messageChain = splitChain;
          } catch (error) {
            console.error(`[Client] 加载分片消息失败 (${item.id}):`, error);
          }
        }

        const current = store.contactors[String(item.id)];
        // Do not overwrite messages that arrived from the server or user while
        // background hydration was running.
        if (
          current &&
          current.messageChain.length === 0 &&
          messageChain?.length
        ) {
          store.hydrateContactorMessages(String(item.id), messageChain);
        }
      }),
    );

    if (needsMigration) {
      console.log("[Client] 已在后台完成历史会话消息分片迁移");
      await this._setLocalStorage();
    }
  }
  /**
   * 加载客户端本地设置，覆盖 name / title / avatar
   */
  async loadClientSettings() {
    const store = getStore("config");
    if (store) {
      const settings = await store.loadClientSettings();
      this._clientSettings = settings || {};
    } else {
      try {
        const settings = await getClientSettings();
        this._clientSettings = settings || {};
        if (settings?.profile) {
          const { name, title, avatar } = settings.profile;
          if (name) this.name = name;
          if (title) this.title = title;
          if (avatar !== undefined) this.avatar = avatar;
        }
      } catch (e) {
        console.warn("[Client] 加载客户端设置失败:", e);
        this._clientSettings = {};
      }
    }
  }

  /**
   * Replay cached contactors into the store once Pinia is active.
   * Call this from main.js immediately after app.use(pinia).
   */
  replayToStore() {
    const store = getStore();
    if (!store) return;
    if (this._pendingContactList !== undefined) {
      store.loadContactors(this._pendingContactList);
      this._pendingContactList = undefined;
    }
  }

  /**
   * 独立持久化单个联系人的消息链（轻量安全，体积小，零 OOM 风险）
   * @param {string} contactorId
   */
  async _saveContactorMessagesNow(contactorId) {
    const store = getStore();
    if (!store || !contactorId) return;

    // 零本地历史原则：渠道 Bot 历史由服务端 MemoryStore 单一真实源管理，前端绝不写入 localforage
    const contactor = store.contactors[contactorId];
    if (
      contactor?.platform === "agent" ||
      contactor?.platform === "sub_agent"
    ) {
      return;
    }

    try {
      const messages = store.toMessagesJSON(contactorId);
      if (messages !== null && messages !== undefined) {
        await localforage.setItem(
          `mio_msg_${contactorId}`,
          JSON.stringify(messages),
        );
      }
    } catch (err) {
      console.error(`[Client] 保存会话 ${contactorId} 消息失败:`, err);
      throw err;
    }
  }

  /**
   * 删除某个联系人的独立消息链分片
   * @param {string} contactorId
   */
  async removeContactorMessages(contactorId) {
    if (!contactorId) return;
    try {
      await localforage.removeItem(`mio_msg_${contactorId}`);
    } catch (err) {
      console.error(`[Client] 删除会话 ${contactorId} 消息失败:`, err);
    }
  }

  /**
   * Save user information to localStorage (仅持久化元数据，不含巨型 messageChain)
   */
  async _setLocalStorage() {
    const store = getStore();
    if (!store) return;

    try {
      gateway.flushAllBuffers();
    } catch (err) {
      console.error("Failed to flush all stream buffers:", err);
    }

    // saveNow is also the persistence barrier before stream-cache ACKs. Flush
    // message shards first; metadata alone cannot restore an adjusted reply.
    await this.flushContactorMessages();

    const client = {
      id: this.id,
      code: this.code,
      contactList:
        typeof store.toMetadataJSON === "function"
          ? store.toMetadataJSON()
          : store.toJSON(),
    };
    await localforage.setItem("client", JSON.stringify(client));
    await localforage.setItem("mio_boot_id", this._bootId || "");
    console.log("Client metadata saved");
  }

  /**
   * Login
   * @param {string} code Access code
   * @returns {Promise} Login result
   */
  /**
   * 凭证变更时的平滑重新认证（SSOT 联动）
   * @param {string|null} newCode
   */
  async reauth(newCode = null) {
    this.code = newCode || null;
    if (typeof localStorage !== "undefined") {
      if (newCode) {
        localStorage.setItem("admin_code", newCode);
      } else {
        localStorage.removeItem("admin_code");
      }
    }
    this.saveNow();
    return this.login(this.code);
  }

    async login(code) {
    this.code = code;
    this.isConnecting = true;
    this.emit("connection_connecting", true);

    return new Promise((resolve, reject) => {
      const socket = new Socket(
        this.id,
        this.code,
        this.contactList.length === 0,
      );

      socket.on("connect", async (info) => {
        console.log("Login successful");
        this.isConnected = true;
        this.isConnecting = false;
        this.socket = socket;
        const connStore = getStore("connection");
        if (connStore) connStore.setConnected(true);
        this.emit("socket_ready", socket);
        this.emit("connection_changed", true);
        this.emit("connection_connecting", false);
        this.config.setLlmModels(info.models);
        // 同步到 Pinia configStore，确立统一的 Single Source of Truth
        const configStore = getStore("config");
        if (configStore && typeof configStore.setModels === "function") {
          configStore.setModels(info.models);
        } else if (configStore && info.models) {
          configStore.models = info.models;
        }
        if (info.is_admin && this.code && typeof localStorage !== "undefined") {
          localStorage.setItem("admin_code", this.code);
        }
        // 模型规格元数据（登录即下发，按权限筛选），供 MemoryManager 等展示动态压缩上限
        if (info.models_meta && configStore) {
          configStore.setModelsMeta(info.models_meta);
        }
        this.addMsgListener();

        // 后端重启检测：bootId 变化说明进程已重启，
        // 清扫 UI 上因流缓存丢失而永远"执行中"的 tool_call
        if (info.bootId && this._bootId && info.bootId !== this._bootId) {
          const store = getStore();
          if (store && typeof store.markInterruptedToolCalls === "function") {
            store.markInterruptedToolCalls();
          }
          gateway.recoverPendingAdjustments({ backendRestart: true });
          console.log(
            "[BootId] 检测到后端重启 (" +
              this._bootId +
              " -> " +
              info.bootId +
              ")，已清扫中断的工具调用",
          );
        }
        this._bootId = info.bootId || this._bootId;
        this.saveNow(); // 立即持久化新 bootId

        // Connection status is already online; wait only before configuration-
        // dependent post-login setup such as default contact creation.
        await this._backgroundInitPromise;

        if (this.contactList.length == 0) {
          this.genDefaultConctor(info);
        } else if (info.onebot_enabled) {
          // 即使不是第一次登录，如果开启了 OneBot 且列表中没有，也补上
          const hasOneBot = this.contactList.some(
            (c) => c.platform === "onebot",
          );
          if (!hasOneBot) {
            const onebotConfig = {
              id: this.genFakeId(),
              name: "OneBot",
              namePolicy: 1,
              avatarPolicy: 1,
              avatar:
                typeof this.bot_qq === "string" &&
                (this.bot_qq.startsWith("http") || this.bot_qq.startsWith("/"))
                  ? this.bot_qq
                  : `/p/qava?q=${this.bot_qq ?? 1099834705}`,
              title: "云崽",
              priority: 0,
              options: {},
              lastUpdate: -Infinity,
            };
            this.addConcator("onebot", onebotConfig);
          }
        }
        // 自动同步服务端常驻的渠道 Bot
        this.syncChannelBots();

        if (info.pendingTasks && Array.isArray(info.pendingTasks)) {
          console.log("[Login] 待同步任务 (pendingTasks):", info.pendingTasks);
          console.log(
            "[Login] 当前联系人列表:",
            this.contactList.map((c) => ({ id: c.id, name: c.name })),
          );

          info.pendingTasks.forEach((taskId) => {
            const contactor = this.getContactor(taskId);
            if (contactor) {
              console.log(
                `[Login] 任务状态检查: ${contactor.name} (${taskId}), 当前活跃状态: ${contactor.active}`,
              );

              // 只有当该 Agent 不是当前活跃窗口时，才显示红点并触发后台拉取
              if (!contactor.active) {
                contactor.hasPendingTask = true;
                this.socket.enterChat(taskId);
              }
            } else {
              console.warn(
                `[Login] 匹配失败: 无法找到 ID 为 ${taskId} 的联系人`,
              );
            }
          });
        }

        this.setEverLogin();
        this.setLocalStorage();
        resolve(info);
      });

      socket.on("connect_error", (error) => {
        console.log("Login failed", error);
        this.isConnected = false;
        this.isConnecting = false;
        const connStore = getStore("connection");
        if (connStore) connStore.setConnected(false);
        this.emit("connection_changed", false);
        this.emit("connection_connecting", false);
        this.emit("connect_error", error);
        reject(error.message);
      });

      socket.on("connecting", (status) => {
        this.isConnecting = !!status;
        const connStore = getStore("connection");
        if (connStore) connStore.setConnecting(!!status);
        this.emit("connection_connecting", !!status);
      });

      // 监听连接状态变化并同步到 client
      socket.on("connection_changed", (status) => {
        this.isConnected = !!status;
        if (status) this.isConnecting = false;
        const connStore = getStore("connection");
        if (connStore) {
          connStore.setConnected(!!status);
          if (status) connStore.setConnecting(false);
        }
        this.emit("connection_changed", status);
      });

      socket.connect();
    });
  }

  addMsgListener() {
    this.socket.on("onebot_message", (e) => {
      gateway.handleOnebotMessageEvent(e);
    });

    this.socket.on("llm_message", (e) => {
      gateway.handleLlmMessageEvent(e);
    });

    this.socket.on("channel_message", (e) => {
      gateway.handleChannelMessageEvent(e);
    });

    this.socket.on("system_message", (e) => {
      try {
        if (!e) return;

        // 支持后端推送的 plugins 更新
        if (e.type === "plugins_updated") {
          console.log("[Plugin System] 检测到后端插件更新，正在刷新数据...");
          if (this.config && typeof this.config.loadllmTools === "function") {
            this.config.loadllmTools();
          }
          this.emit("plugins_updated", e.data);
          return;
        }

        // 支持后端推送的 models/providers 更新
        if (e.type === "models_updated" && e.data) {
          const { providers, models, models_meta, default_model } = e.data;
          const configStore = getStore("config");

          // 更新模型规格元数据（按权限筛选）
          if (models_meta && configStore) {
            configStore.setModelsMeta(models_meta);
          }

          // 同步更新 Pinia configStore
          if (models && configStore && typeof configStore.setModels === "function") {
            configStore.setModels(models);
          } else if (models && configStore) {
            configStore.models = models;
          }

          // 更新 Config 中的 llmModels (向后兼容)
          if (
            models &&
            this.config &&
            typeof this.config.setLlmModels === "function"
          ) {
            this.config.setLlmModels(models);
            console.log("LLM models updated from system message");
          }

          // 更新 baseConfig 中的 providers 列表 (llm_providers)
          if (
            providers &&
            this.config &&
            typeof this.config.updateBaseConfig === "function"
          ) {
            try {
              // 检查是否是新的 API 结构（providers 数组中包含 default_model）
              const hasNewStructure = providers.some(
                (p) => p.default_model !== undefined,
              );

              if (hasNewStructure) {
                // 新结构：直接使用 providers 数组
                this.config.updateBaseConfig({ llm_providers: providers });
              } else {
                // 旧结构：同时传递 providers 和 default_model
                this.config.updateBaseConfig({
                  llm_providers: providers,
                  default_model,
                });
              }
              console.log("LLM providers updated from system message");
            } catch (err) {
              console.error("Failed to update baseConfig.llm_providers:", err);
            }
          }

          // 广播事件给客户端监听者（比如 UI）
          this.emit("models_updated", { providers, models, models_meta });
          return;
        }

        // Channel 自主切换模型后，同步管理界面与本地联系人镜像。
        if (e.type === "channel_config_updated" && e.data?.channel) {
          const channel = e.data.channel;
          const store = getStore();
          const contactor = store?.contactors?.[channel.id];
          if (contactor) {
            if (!contactor.options) contactor.options = {};
            if (Object.hasOwn(channel, "provider")) {
              contactor.options.provider = channel.provider || "";
            }
            if (Object.hasOwn(channel, "model")) {
              contactor.options.model = channel.model || "";
            }
            if (channel.name !== undefined) contactor.name = channel.name;
            if (channel.avatar !== undefined) contactor.avatar = channel.avatar;
            store.updateContactor(contactor.id, { ...contactor });
            store.updateContactorSummary(contactor);
            this.setLocalStorage();
          }
          this.emit("channel_config_updated", channel);
          return;
        }

        // 处理后端自动总结的标题更新
        if (e.type === "chat_title_updated" && e.data) {
          const { contactorId, title } = e.data;
          const store = getStore();
          const contactor = store.contactors[contactorId];
          if (contactor) {
            console.log(
              `[System] 对话标题已由后端更新: ${contactor.name} -> ${title}`,
            );
            contactor.name = title;
            store.loadContactorName(contactor);
            store.updateContactorSummary(contactor);
            this.setLocalStorage();
          }
          return;
        }

        // 处理 Agent 自主更新自身人设、头衔、职责与 System Prompt
        if (e.type === "agent_profile_updated" && e.data) {
          const {
            contactorId,
            memberId,
            memberName,
            name,
            prompt,
            opening,
            title,
            intro,
          } = e.data;
          const newOpening = prompt !== undefined ? prompt : opening;
          const store = getStore();
          const targetContactorId = contactorId || store.activeContactorId;
          let contactor = store.contactors[targetContactorId];

          // 如果没有根据 targetContactorId 找到，且有 memberId，遍历所有群聊查找该成员所在群
          if (!contactor && memberId) {
            contactor = Object.values(store.contactors).find(
              (c) =>
                Array.isArray(c.members) &&
                c.members.some(
                  (m) =>
                    String(m.id) === String(memberId) ||
                    String(m.agentId) === String(memberId) ||
                    (memberName && String(m.name) === String(memberName)),
                ),
            );
          }

          if (contactor) {
            if ((memberId || memberName) && Array.isArray(contactor.members)) {
              const member = contactor.members.find(
                (m) =>
                  (memberId &&
                    (String(m.id) === String(memberId) ||
                      String(m.agentId) === String(memberId))) ||
                  (memberName && String(m.name) === String(memberName)),
              );
              if (member) {
                if (name !== undefined && name.trim()) {
                  member.name = name.trim();
                }
                if (title !== undefined) {
                  member.title = title.trim();
                }
                if (intro !== undefined) {
                  member.intro = intro.trim();
                }
                if (newOpening !== undefined) {
                  if (!member.options) member.options = {};
                  if (!member.options.presetSettings) {
                    member.options.presetSettings = {};
                  }
                  member.options.presetSettings.opening = newOpening;
                }
                store.updateContactor(contactor.id, {
                  members: [...contactor.members],
                });
                store.updateContactorSummary(contactor);
                console.log(
                  `[System] 群成员 [${member.name}] 设定/头衔/职责已自主更新:`,
                  { name, title, intro, newOpening },
                );
              }
            } else {
              if (name !== undefined && name.trim()) {
                contactor.name = name.trim();
                store.loadContactorName(contactor);
              }
              if (title !== undefined) {
                contactor.title = title.trim();
              }
              if (intro !== undefined) {
                contactor.intro = intro.trim();
              }
              if (newOpening !== undefined) {
                if (!contactor.options) contactor.options = {};
                if (!contactor.options.presetSettings) {
                  contactor.options.presetSettings = {};
                }
                contactor.options.presetSettings.opening = newOpening;
              }
              store.updateContactor(contactor.id, { ...contactor });
              store.updateContactorSummary(contactor);
              console.log(
                `[System] Agent [${contactor.name}] 设定已自主更新:`,
                { name, title, intro, newOpening },
              );
            }
            this.setLocalStorage();
          }
          return;
        }

        console.log("System message received:", e);
      } catch (err) {
        console.error("Error handling system_message:", err, e);
      }
    });
  }

  async syncChannelBots() {
    try {
      const { useConfigStore } = await import("@/stores/configStore.js");
      const configStore = useConfigStore();
      const hasAdmin =
        configStore.isAuthenticated ||
        !!localStorage.getItem("admin_code") ||
        this.isAdmin;
      if (!hasAdmin) return;

      const store = getStore();
      if (!store) return;
      const { configAPI } = await import("@/lib/configApi.js");
      const res = await configAPI.request("/api/agents");
      const agents = res?.data?.agents || [];
      const agentIds = new Set(agents.map((agent) => String(agent.id)));

      // Channel is transport only. Drop contacts produced by the removed
      // channel-as-agent model, including the synthetic web-default contact.
      for (const [id, contactor] of Object.entries(store.contactors)) {
        if (
          contactor?.platform === "channel" ||
          (contactor?.platform === "agent" && !agentIds.has(String(id)))
        ) {
          store.removeContactor(id);
        }
      }

      for (const agent of agents) {
        let existing = store.contactors[agent.id];
        if (!existing) {
          existing = await store.addAgentContactor({
            id: agent.id,
            name: agent.name || "Agent",
            avatar: agent.avatar || "/static/icons/512x512.png",
            defaultSessionId: agent.defaultSessionId,
            model: agent.model || "",
            provider: agent.provider || "",
            intro: agent.description || "Agent",
            priority: 0,
            lastUpdate: agent.updatedAt || Date.now(),
          });
        } else {
          existing.platform = "agent";
          existing.agentId = agent.id;
          existing.sessionId = agent.defaultSessionId;
          existing.namePolicy = 1;
          existing.avatarPolicy = 1;
          if (agent.name) existing.name = agent.name;
          if (agent.avatar) existing.avatar = agent.avatar;
          existing.intro = agent.description || "Agent";
          if (existing.priority === undefined) existing.priority = 0;
          existing.lastUpdate = agent.updatedAt || existing.lastUpdate;
          if (!existing.options) existing.options = {};
          if (Object.hasOwn(agent, "model")) {
            existing.options.model = agent.model || "";
          }
          if (Object.hasOwn(agent, "provider")) {
            existing.options.provider = agent.provider || "";
          }
        }
      }
      this.setLocalStorage();
      this.emit("agent_contacts_synced", agents);
    } catch (err) {
      console.warn("[Client] 自动同步渠道 Bot 失败:", err.message);
    }
  }

  /**
   * Logout
   */
  async logout() {
    this.isConnected = false;
    const connStore = getStore("connection");
    if (connStore) connStore.setConnected(false);
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    this.setLocalStorage();
  }

  /**
   * Set base information
   * @returns {Promise} Base information
   */
  async loadOriginBaseInfo() {
    try {
      const res = await fetch("/api/base_info");
      const { data } = await res.json();
      if (data) {
        this.config.setBaseConfig(data);
        this.loadBaseInfo(data);
      }
      return data;
    } catch (e) {
      console.warn("[Client] 加载基础信息失败:", e.message);
      return null;
    }
  }

  loadBaseInfo(data) {
    this.admin_qq = data.admin_qq;
    this.bot_qq = data.bot_qq;

    // 本地已有头像（无论是系统默认、QQ、URL 还是上传）优先级最高，严禁被服务端 base_info 覆写！
    // 只有在当前完全未设置 avatar 且不存在本地缓存设置时，才以服务端 admin_qq 作为后备 fallback
    const currentAvatar = this.avatar;
    const hasLocalSettings = !!localStorage.getItem("client_settings_profile");

    if (!currentAvatar && !hasLocalSettings) {
      if (
        typeof this.admin_qq === "string" &&
        (this.admin_qq.startsWith("http") || this.admin_qq.startsWith("/"))
      ) {
        this.avatar = this.admin_qq;
      } else if (this.admin_qq) {
        this.avatar = `/p/qava?q=${this.admin_qq}`;
      }
    }

    const onebotContactor = this.getContactor(null, 10000);
    if (onebotContactor) {
      if (
        typeof this.bot_qq === "string" &&
        (this.bot_qq.startsWith("http") || this.bot_qq.startsWith("/"))
      ) {
        onebotContactor.avatar = this.bot_qq;
      } else {
        onebotContactor.avatar = `/p/qava?q=${this.bot_qq}`;
      }
    }
  }

  /**
   * Upload file or image
   * @param {File|Blob|string} fileOrImage - File object, Blob, or base64 string for images
   * @param {Object} options - Upload options
   * @param {boolean} options.isImage - Indicates if upload is an image
   * @param {Function} options.onProgress - Progress callback (percent complete)
   * @returns {Promise<Object>} Upload result
   */
  async uploadFile(fileOrImage, options = {}) {
    const { isImage = false, onProgress = null } = options;

    // Handle image upload (base64 string or blob)
    if (
      isImage ||
      (typeof fileOrImage === "string" && fileOrImage.startsWith("data:"))
    ) {
      return this.uploadImage(fileOrImage, options);
    }

    const file = fileOrImage;
    return new Promise((resolve, reject) => {
      const chunkSize = 1024 * 1024; // 1MB
      let md5Hash = null;

      const finalizeUpload = async (totalChunks) => {
        try {
          const response = await fetch("/api/upload/finalize", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-browser-fingerprint": fingerprint,
              "x-admin-code": localStorage.getItem("admin_code") || "",
              "x-user-code": localStorage.getItem("user_code") || "",
            },
            body: JSON.stringify({
              totalChunks,
              md5: md5Hash,
              filename: file.name,
            }),
          });

          if (!response.ok) {
            throw new Error(`HTTP error ${response.status}`);
          }

          const data = await response.json();
          resolve(data);
        } catch (error) {
          reject({ error: `Finalization error: ${error.message}` });
        }
      };

      const uploadChunk = async (chunk, index, totalChunks) => {
        // iOS WebKit: file.slice() 的 Blob 直接进 FormData 会被序列化成畸形 multipart，
        // 导致后端 busboy 报 "Unexpected end of form"（HTTP 500）。
        // 先读成 ArrayBuffer 再包成全新 File，绕开 iOS 的 slice 序列化缺陷。
        let filePart = chunk;
        try {
          const buf = await chunk.arrayBuffer();
          filePart = new File([buf], file.name, {
            type: file.type || "application/octet-stream",
          });
        } catch (error) {
          return Promise.reject(`Chunk read error: ${error.message}`);
        }

        return new Promise((resolve, reject) => {
          const formData = new FormData();
          formData.append("file", filePart);
          formData.append("md5", md5Hash);
          formData.append("chunkIndex", index);
          formData.append("totalChunks", totalChunks);
          formData.append("filename", file.name);

          const xhr = new XMLHttpRequest();
          xhr.open("POST", "/api/upload/chunk", true);
          xhr.setRequestHeader("x-browser-fingerprint", fingerprint);
          xhr.setRequestHeader("x-admin-code", localStorage.getItem("admin_code") || "");
          xhr.setRequestHeader("x-user-code", localStorage.getItem("user_code") || "");

          // Track progress if callback provided
          if (onProgress) {
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable) {
                // Calculate overall progress based on chunks
                const chunkProgress = event.loaded / event.total;
                const overallProgress =
                  (index / totalChunks + (1 / totalChunks) * chunkProgress) *
                  100;
                onProgress(Math.round(overallProgress));
              }
            };
          }

          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(); // Successful upload
            } else {
              reject(xhr.statusText); // Failed upload
            }
          };

          xhr.onerror = () => {
            reject("Network Error");
          };

          xhr.send(formData);
        });
      };

      const uploadFileChunks = async () => {
        if (!file || !md5Hash) {
          return reject({ error: "Invalid file or missing hash" });
        }

        // --- 秒传校验开始 ---
        try {
          console.log("尝试秒传校验...");
          const response = await fetch("/api/upload/finalize", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-browser-fingerprint": fingerprint,
              "x-admin-code": localStorage.getItem("admin_code") || "",
              "x-user-code": localStorage.getItem("user_code") || "",
            },
            body: JSON.stringify({
              totalChunks: 1,
              md5: md5Hash,
              filename: file.name,
            }),
          });
          // 415 = 类型不支持（终局判定）：直接终止，绝不再回退去传分片
          if (response.status === 415) {
            const err = await response.json().catch(() => ({}));
            console.warn("秒传预检：文件类型不支持，终止上传:", err.message);
            return reject({ error: err.message || "不支持的文件类型" });
          }
          if (response.ok) {
            const data = await response.json();
            // 如果后端确认文件已存在，会返回带有 data.url 的成功响应
            if (data && data.code === 0 && data.data && data.data.url) {
              console.log("秒传校验成功，直接返回文件 URL:", data.data.url);
              resolve(data);
              return;
            }
          }
        } catch (e) {
          console.warn("秒传预检失败，转向正常分片上传流程:", e);
        }
        // --- 秒传校验结束 ---

        const totalChunks = Math.ceil(file.size / chunkSize);

        try {
          for (
            let currentChunk = 0;
            currentChunk < totalChunks;
            currentChunk++
          ) {
            const start = currentChunk * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const chunk = file.slice(start, end);

            await uploadChunk(chunk, currentChunk, totalChunks);
          }

          // All chunks uploaded, finalize
          await finalizeUpload(totalChunks);
        } catch (error) {
          reject({ error: `Upload error: ${error}` });
        }
      };

      // Start worker to calculate MD5
      const worker = new UploadWorker();
      worker.postMessage({ file, chunkSize });

      worker.onmessage = (e) => {
        if (e.data.hash) {
          md5Hash = e.data.hash;
          worker.terminate(); // MD5 计算完成，释放 worker 资源
          console.log("MD5 calculated. Starting upload...");
          uploadFileChunks();
        } else if (e.data.error) {
          reject({ error: e.data.error });
          worker.terminate();
        }
      };

      worker.onerror = (error) => {
        console.error("Worker error:", error);
        reject({ error: `Worker error: ${error.message}` });
        worker.terminate();
      };
    });
  }

  /**
   * Upload image with progress monitoring support
   * @param {FormData} formData - Image form data
   * @param {Object} options - Upload options
   * @param {Function} options.onProgress - Progress callback
   * @returns {Promise<Object>} Upload result
   */
  async uploadImage(formData, options = {}) {
    const { onProgress = null } = options;
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload/image", true);
      xhr.setRequestHeader("x-browser-fingerprint", fingerprint);

      if (onProgress) {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            const progress = (event.loaded / event.total) * 100;
            onProgress(Math.round(progress));
          }
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            resolve(data);
          } catch {
            reject(new Error("Parse response failed"));
          }
        } else {
          reject(new Error(`HTTP error ${xhr.status}`));
        }
      };

      xhr.onerror = () => {
        reject(new Error("Network Error"));
      };

      xhr.send(formData);
    });
  }

  /**
   * Convert Blob to base64 string
   * @param {Blob} blob - Image blob
   * @returns {Promise<string>} Base64 string
   */
  async _convertBlobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }
}
