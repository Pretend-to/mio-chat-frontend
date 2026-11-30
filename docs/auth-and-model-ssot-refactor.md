# MioChat 鉴权与模型调配系统重构规范 (SSOT 架构演进)

## 1. 背景与核心问题

在当前的系统实现中，前端存在严重的**状态双轨制（State Split-Brain）**，破坏了单一真实数据源（Single Source of Truth, SSOT）原则，导致出现“HTTP 管理接口认出管理员身份并获取全量模型，但对话输入框仅显示游客模型”的致命 Bug。

### 1.1 凭据双轨制
* **REST HTTP 层**：通过 Pinia `configStore.adminCode`（持久化在 `localStorage['admin_code']`）提供鉴权凭据，设置面板及配置接口均以此为准。
* **WebSocket 长连接层**：由老单例 `Client` 自行读取并向 IndexedDB（`localforage.getItem('client')`）持久化 `client.code`。一旦用户初次以游客身份访问，`code: null` 被持久化到数据库中。即使后续在 UI 或设置中输入管理员密码，长连接重连与初始化仍只读 IndexedDB 里的 `null`，导致 WebSocket 始终以 Guest 身份建立连接。

### 1.2 模型状态双轨制
* **Pinia 存储层**：`configStore.models` 存储从 REST API 获取的完整模型列表（含各类 Provider 的全部模型）。
* **Client 本地缓存层**：`client.config.llmModels` 存储在 `localStorage['app_config_v1']` 中，仅由 WebSocket 登录握手报文的 `info.models` 填充。输入栏 `useInputLLMOptions` 仅读取 `client.config.getLlmModels()`。
* **脱节链路**：因为 WebSocket 是游客身份，后端只下发游客模型并覆盖了 `client.config.llmModels`，导致用户即使拥有管理员权限，输入栏也只能选到游客模型。

---

## 2. 重构设计原则

1. **废黜冗余数据库凭证**：IndexedDB 仅用于管理客户端业务数据（联系人树、离线消息链），彻底废除 `client.code` 在 IndexedDB 中的存储与持久化，杜绝脏值污染。
2. **统一凭证事实源**：以 Pinia `useConfigStore`（底层同步 `localStorage['admin_code']`）作为全局唯一的鉴权凭证中心。
3. **长连接与凭证生命周期联动**：`Client` 类通过统一访问器获取当前凭证。当管理员登录、登出或凭证变更时，通知长连接使用最新凭证平滑重新认证（Re-auth），无需刷新整页。
4. **统一模型状态管理**：全量模型数据统一收敛至 `configStore.models`。无论来源于 WebSocket `login` 握手推送、后端 `models_updated` 事件，还是 HTTP `fetchConfig`，统一调用 `configStore.setModels()`，输入组件直接声明式消费响应式 store。

---

## 3. 具体修改模块与任务拆解

### 任务 A：Client 凭证逻辑解耦与 SSOT 归一
* **涉及文件**：`src/lib/client.js`
* **变更点**：
  1. `getLocalStorage` 与 `loadLocalStorage`：移除对 `client.code` 的依赖与写入；
  2. `saveNow`（持久化 client 元数据）：不再保存 `code` 字段到 IndexedDB；
  3. `code` 属性重构为 getter 或在初始化时统一从全局凭证中心读取；
  4. 新增 `reauth(newCode)` 方法，用于在凭据变更时代替重新建连，支持无刷新重登。

### 任务 B：模型状态流转收敛至 Pinia
* **涉及文件**：
  * `src/lib/client.js`
  * `src/stores/configStore.js`
  * `src/composables/useInputLLMOptions.js`
* **变更点**：
  1. `configStore.js`：新增 `setModels(models)` 统一写入 Action，并维护更新时间戳与响应式派生；
  2. `client.js`：在 `socket.on('connect')` 和 `models_updated` 处理函数中，直接调用 `configStore.setModels(info.models)`，不再向遗留的 `app_config_v1` 写入死模型；
  3. `useInputLLMOptions.js`：直接使用 `useConfigStore().models` 响应式计算属性，废除 `client.config.getLlmModels()` 的死调用。

### 任务 C：登录/切换账号流程闭环
* **涉及文件**：
  * `src/views/AuthView.vue`
  * `src/views/SettingsView.vue`
* **变更点**：
  1. `AuthView` 登录成功后，除了写入 `configStore.setAdminCode(code)`，触发长连接的凭据同步；
  2. `SettingsView` 切换账号/清除凭据时，同步重置长连接状态为游客态，触发对应模型列表刷新。

---

## 4. 验证与验收标准

1. **首次访客场景**：不输入验证码，长连接以 Guest 模式连接，下发且仅下发游客模型；
2. **管理员登录场景**：在登录页或设置页填入管理员验证码后，长连接立即升级为 Admin，无需刷新页面即下发全量模型，InputBar 模型选择下拉栏秒级刷新；
3. **页面刷新场景**：刷新页面后，自动携带 `admin_code` 建立 WebSocket 连接，保持管理员权限，绝不再回退至游客态；
4. **退出登录场景**：登出后凭证清除，长连接降级为 Guest，输入框模型列表平滑回退，无页面报错。
