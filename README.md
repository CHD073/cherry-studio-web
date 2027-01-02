# Cherry Studio Web

一个只保留十五个核心能力的 Cherry Studio 网页版独立应用：

1. **模型服务**：管理各家模型供应商的 API Key、Base URL 与模型列表，支持单模型「对外显示」开关（关闭仅隐藏单模型网关入口，仍可用于模型路由组与连接测试）、自动识别对话 / 向量嵌入 / 重排序 / 图像生成 / 语音模型并按用途连接测速（显示响应耗时与探测接口）、逐模型「提供商重写」（覆盖协议、API Key、Base URL、API 路径、自定义 Headers 与 Body）、内置与自定义模型来源，并支持通过网页 OAuth 登录 Cherry Cloud 使用 Cherry Plus 订阅模型与查看用量额度
2. **API 网关**：把「模型服务」中已开启「对外显示」的单模型与「模型路由组」统一封装成 OpenAI 兼容（Chat / Embeddings / Images / Speech / Transcriptions / Rerank / Responses）、Anthropic Messages 兼容（`/v1/messages`）、文档文本提取（`/v1/documents/extract`，含 PDF 文本层与 OCR）与模型列表接口，并支持模型别名、失败重试与回退；关闭「对外显示」的模型不会暴露给单模型接口
3. **MCP 服务器**：连接、检查并调用 MCP 的工具、资源与 Prompt
4. **MCP 聚合网关**：把已启用并连接的 MCP 服务器聚合为一个 Streamable HTTP 端点 `/mcp`，按网关密钥限定可访问的服务器与具体工具，并附带内置联网工具（`web_search` / `web_fetch`）、知识库工具（`knowledge_list` / `knowledge_search`）、记忆工具（`memory_*`）、技能工具（`skill_list` / `skill_get`）与提示词库 MCP Prompts
5. **知识库**：上传或粘贴文档（含 .docx / .xlsx / .pptx / .html / PDF 与图片 OCR 自动提取文本），切分为片段并调用 Embedding 模型向量化，供本地 Agent 通过 MCP 语义检索
6. **记忆服务**：跨 Agent 的命名空间长期记忆，支持语义检索与原地更新
7. **定时任务**：常驻 cron 调度自动调用模型生成内容，可写入运行日志、通过出站 Webhook（通用 JSON 或钉钉 / 企业微信 / 飞书群机器人格式）推送结果，并由每任务独立的入站 Webhook 随时触发
8. **提示词库**：沉淀带 `{{变量}}` 占位符的提示词模板，启用后以原生 MCP Prompt（`promptlib__*`）暴露给本地 Agent
9. **Skills 仓库**：在线管理 SKILL.md 风格的技能包，通过 `skill_list` / `skill_get` MCP 工具与 `GET /v1/skills` 分发给本地 Agent
10. **模型路由与治理**：模型别名（指向已开启「对外显示」的单模型或模型路由组）、可重试错误下的同模型重试与回退模型链（回退仅可选对外显示的单模型）、模型单价与用量统计面板（总览 / 构成 / 性能：日趋势、Token 构成、用量分布、首 Token 延迟、生成速度、思考耗时与缓存命中率，Token 以 K / M / B 显示）
11. **总览与治理**：服务总览仪表盘、按网关密钥的每日请求 / 每月 Token 配额、管理端写操作审计日志
12. **IM 双向频道**：Telegram Bot 长轮询自动收发消息，或通过通用 Webhook 频道同步调用模型并保留会话上下文
13. **Mini Apps**：在线编写单文件 HTML 小工具，以 CSP sandbox（不透明源）托管在公开地址 `/apps/<slug>`；AI / Agent 可通过 MCP 内置工具 `mini_app_list` / `mini_app_get` / `mini_app_create` / `mini_app_update` / `mini_app_delete` 生成、读取、修改和删除 Mini Apps
14. **备份与同步**：完整配置（含最近 500 条网关对话日志）JSON 快照导出 / 导入，以及 WebDAV 一键上传与恢复
15. **模型路由组**：通过「模型路由组」页面将多个供应商的模型（包括关闭了「对外显示」的内部模型）组合为一个高可用网关模型，支持优先级 / 权重随机 / 轮询选择、超时切换、重试、熔断、主动健康检查与实时监控

界面为中文，支持浅色 / 深色主题，数据完全保存在本机。本项目是独立实现，与 Cherry Studio 官方无隶属关系，也不使用其品牌 Logo；预设供应商目录来自开源 npm 包 [`@cherrystudio/provider-registry`](https://www.npmjs.com/package/@cherrystudio/provider-registry)。

---

## 功能

### 1. 模型服务

- 33 个内置供应商预设（OpenAI、Anthropic、Google Gemini、DeepSeek、硅基流动、阿里云百炼、智谱、Kimi、MiniMax、火山引擎、百度千帆、Ollama、OpenRouter 等），从同源供应商目录读取模型并排序推荐
- 支持「自定义供应商」接入任意兼容服务，三种协议：
  - `openai`：OpenAI 兼容 `/chat/completions` + `/models`
  - `anthropic`：Anthropic Messages API `/v1/messages`
  - `gemini`：Google Gemini `generateContent` / `streamGenerateContent`
- 每个供应商可配置 API Key、Base URL，并可随时启用 / 停用（停用供应商后其全部模型不再参与网关与模型路由组）
- 模型管理：从上游拉取模型并多选添加、手动批量添加、删除、搜索筛选（全部 / 对外显示 / 不对外显示）、批量切换对外显示与移除未对外显示模型
- **单模型「对外显示」开关**：模型列表中的开关控制该模型是否直接对外暴露（**关闭不是停用，而是不对外显示**）：
  - 开启时出现在 `GET /v1/models`、Playground、模型别名 / 回退选择中，可直接作为单模型调用
  - 关闭时从 `GET /v1/models` 隐藏且不允许客户端直接按单模型调用（返回 404），但仍保持可用，可加入「模型路由组」参与调度与健康检查，也可随时进行单模型连接测试
- **单模型连接测速**：模型列表（含普通供应商与 Cherry Plus）每行提供闪电图标测试按钮（`POST /api/providers/:id/models/test`），按模型推断用途选择对应探测接口并支持当前表单未保存的 Base URL / API Key，且不受「对外显示」开关限制：
  - 对话模型 → `POST /chat/completions`（`max_tokens=1`）
  - 向量嵌入 → `POST /embeddings`（`input: ["ping"]`）
  - 重排序 → `POST /rerank`（`query: "ping"`、`documents: ["ping","pong"]`）
  - 图像生成 → `POST /images/generations`（生成 1 张最小提示图，界面先确认可能计费）
  - 语音识别 → `POST /audio/transcriptions`（服务端生成约 0.1 秒静音 WAV 探测）
  - 语音合成 → `POST /audio/speech`（最小文本探测）
  - 成功后在按钮旁直接显示响应耗时（如 `320ms` / `1.2s`），失败展示包含用途与接口的错误提示；Cherry Plus 模型固定按对话模型测速
- **模型用途识别**（`shared/modelKind.ts`）：依据显式功能标签 / 输出模态与模型 ID / 名称规则（如 `bge-m3`、`rerank`、`kolors`、`sensevoice`、`embedding`、`whisper`、`cosyvoice` 等）推断用途；添加模型、从上游 `/models` 拉取、恢复自动值与「同步全部」时自动补齐缺失的用途元数据（如 embedding 模型输出 `vector`、图像生成输出 `image`、语音识别输入 `audio` 输出 `text`），不覆盖已有手动值。模型列表、网关模型卡片显示用途徽标，网关 Playground 只列对话模型与模型路由组，非对话模型「测试」直接调用对应接口探测
- **已知模型参数自动补全**：手动添加模型或从上游 `/models` 拉取模型时，立即按模型 ID 查询内置供应商目录（支持大小写、短名与点号 / 连字符差异，如 `gemini-3.5-flash-lite` ↔ `gemini-3-5-flash-lite`），自动填充上下文窗口、最大输出、输入 / 输出模态、功能标签、思考能力与显示名称（仅补缺失字段，不覆盖传入值或上游返回的元数据）。内置目录未收录且上游未返回参数的模型保持为空而不编造；模型列表显示「未找到参数」徽标，手动添加、上游获取或「同步全部」后 toast 会提示手动补充
- **提供商重写（逐模型）**：每个模型可单独配置 `providerOverride`（在「编辑模型信息 → 提供商重写」页签）：
  - 字段：是否启用、协议（OpenAI 兼容 / Google Gemini / Anthropic Claude）、名称、API Key、API Base URL、API 路径、自定义 Headers（键值对，覆盖同名默认请求头）与自定义 Body（JSON 对象，深度合并到上游请求体，模型 ID 始终由解析结果决定）
  - 留空字段继承父提供商；启用后对该模型的对话、Embeddings、图像、语音、Rerank、连接测试、模型路由组成员、重试回退及知识库 / 记忆内部调用统一生效；模型路由组按各成员自己的重写配置执行
  - `API 路径` 覆盖该模型当前接口的请求路径（如 `/chat/completions`、`/embeddings`、`/images/generations`、`/rerank`、`/audio/speech`、`/audio/transcriptions`），Gemini 支持 `{model}` 与 `{action}` 占位符
  - `PATCH /api/providers/:id/models` 接受 `providerOverride` 对象校验保存，传 `null` 清除；非法协议 / Base URL / 禁止的 Header / Header 换行 / 重复 Header / 非法 Body 返回 400；`providerOverride` 整体以 AES-256-GCM 加密写入 `db.json`，管理接口解密返回用于编辑，`/v1/models` 不暴露；恢复自动值、「同步全部」与 Cherry Plus 同步保留重写配置
- **提供商自定义额度与模型倍率**：供应商详情「额度与倍率」标签页与 Cherry Plus 工作区支持嵌套 Token 额度：
  - 小时 / 周 / 月三层可同时启用；上层包含下层（周额度包含小时已用、月额度包含周已用），同一笔成功调用的 `总 Token × 模型倍率` 同时计入所有已启用层级；同时启用时需满足 月 ≥ 周 ≥ 小时
  - 每层可设置额度上限与「下次重置时间」；到达重置时间后只清零该层已用量并自动推进到下一个周期（小时 +1 小时、周 +7 天、月 +1 个自然月并收敛月末日期），跨多次停机也会追平；重置下层不会扣减上层已用量
  - 模型倍率默认 1，范围 `0.01–1000`（`PATCH /api/providers/:id/models` 支持 `quotaMultiplier`，Cherry Plus 同步与恢复自动值保留）；管理 API 为 `GET /api/providers/:id/quota` 与 `PUT /api/providers/:id/quota`
  - 额度按成功的 Token 用量扣减（网关对话 / Anthropic / Responses / Playground / 模型路由组 / 定时任务 / 频道 / Embeddings 与知识库内部嵌入）；失败请求、手动连接测试与主动健康检查不扣减
  - 任意启用层级耗尽时：直连调用返回 `429 provider_quota_exceeded`（含额度层级与重置时间）；模型路由组中该供应商成员自动跳过并故障转移到下一成员（尝试原因 `provider_quota_exhausted`），成员显示「额度熔断」，额度重置后自动恢复；不依赖熔断器开关
- 模型元数据（仅用于展示与编辑，不参与请求校验）：
  - 字段：上下文窗口、最大输出 `maxOutputTokens`、输入能力 `inputModalities`（文本 / 图片 / 音频 / 视频）、输出能力 `outputModalities`（文本 / 图片 / 音频 / 视频 / 向量）、功能标签 `capabilities`（工具调用、推理、结构化输出、文件输入、图像理解、视频理解、音频理解、音频转写、图像生成、视频生成、音频生成、向量嵌入、重排序等）、思考能力 `reasoning`（`supportedEfforts` 可选档位、`defaultEffort` 默认档位、`thinkingTokenLimits` 思考预算上下限；另保留目录的 `controls` / `wireDialect` 提示）
  - 自动获取：预置供应商目录从同源模型目录映射以上全部字段；从上游 `/models` 拉取时解析常见字段（OpenAI 兼容的 `context_length` / `context_window` / `max_output_tokens` / `architecture.input_modalities` / `architecture.output_modalities` / `supported_parameters` 等；Gemini 的 `inputTokenLimit` / `outputTokenLimit` / `thinking`），拿不到则留空；Cherry Plus 同步账号目录的 `context_window`、`max_output_tokens`、`capabilities` 及可选的 `input_modalities` / `output_modalities` / `reasoning`
  - 手动编辑：「模型服务」页每个模型行与 Cherry Plus 模型卡片的编辑按钮可修改显示名称、上下文窗口、最大输出、输入 / 输出能力、功能标签，以及「支持思考」开关、可选档位、默认档位与思考预算；只提交发生变化的字段。`PATCH /api/providers/:id/models` 接受同名字段（`null` 清空并取消手动标记）与 `restoreAuto: true`（恢复自动值；Cherry Plus 会重新同步）；`POST /api/providers/:id/models/sync-auto` 一键把该提供商全部模型恢复为自动值（优先预置目录，其次内置模型目录，目录外的模型清空手动元数据并把显示名称还原为模型 ID；对外显示状态不变）；`POST /api/providers/:id/models` 也保留传入的元数据，模型加载与备份导入同步保留
  - Cherry Plus 手动覆盖：手动编辑过的字段记录在 `manualFields` 中仅用于界面提示；**每次同步模型**（登录、刷新额度 / 同步模型与额度、打开工作区自动刷新、恢复自动值）都会恢复为账号目录的自动值并清除手动标记（显示名称、上下文窗口、最大输出、功能标签、输入 / 输出模态、思考能力；目录未返回的字段恢复为空），仅保留模型的对外显示状态、提供商重写配置与模型倍率；手动修改只在下次同步前生效
  - 展示位置：模型服务列表行、Cherry Plus 模型卡片与网关模型卡片统一显示「上下文 · 最大输出 · 输入 · 输出 · 思考」摘要、中文功能标签、模型用途徽标（向量嵌入 / 重排序 / 图像生成 / 语音识别 / 语音合成）与「重写」徽标；`/api/gateway` 管理接口的模型条目同样带出这些字段
  - 客户端模型列表（`GET /v1/models`，OpenAI 格式与带 `anthropic-version` 头的 Anthropic 格式）：对外显示的单模型直接返回模型服务里该模型的设定（`contextWindow`、`maxOutputTokens`、`inputModalities`、`outputModalities`、`reasoning`、`capabilities`），为空的字段不返回、不兜底；模型路由组不保存自身参数，每次请求实时取成员列表中第一个当前可用成员（跳过已停用成员、所属供应商已停用、健康检查不通过、熔断打开的成员；按优先级、同优先级按权重、再按添加顺序）的设定，全部成员不可用时只返回基础字段；不缓存、不落库、不请求上游 `/models`；管理端 `/api/gateway` 的模型路由组条目使用同一计算结果
- 测试连接：使用当前表单中的地址与密钥探测上游，并返回发现的模型数量与耗时
- 本地供应商（如 Ollama）允许不填 API Key
- **Cherry Plus（Cherry Cloud 网页 OAuth 登录）**：
  - 在「模型服务」页左侧列表的「账号 → Cherry Plus」点击后，在右侧工作区点击「登录 Cherry Cloud」，浏览器打开 Cherry Cloud 官方授权页；登录 / 扫码授权完成后自动回到本页面
  - 授权流程与 Cherry Studio 桌面端一致：PKCE（S256）+ Ed25519 设备密钥 + 机器码；服务端在本机 `127.0.0.1` 随机端口启动一次性回调接收器。若部署在远程服务器导致浏览器无法访问回调端口，可复制地址栏中的完整回调 URL，在页面内「手动粘贴回调地址完成登录」
  - 登录成功后自动拉取账号权益与模型目录，已授权的 Cherry Plus 模型默认开启「对外显示」并自动接入网关（虚拟供应商 `cherryai-subscription`，显示名「Cherry Plus」）；每个模型卡片均支持切换「对外显示」与点击闪电图标测试单模型连接耗时
  - **用量额度**：工作区展示 Cherry Cloud `/api/v1/account` 返回的 `quota_pools`，按窗口显示「订阅月额度 / 今日额度 / N 天额度 / N 小时额度」、剩余百分比进度条（向下取整，低于 25% 变橙、低于 10% 变红）与说明（订阅月显示「本期至 …；下期付款确认后获得新额度。」，滚动窗口显示下次恢复时间）；打开工作区且快照超过 2 分钟时自动刷新，也可手动「刷新额度」或「同步模型与额度」；免费独立模型的每日次数池不在账号额度接口中，没有 `quota_pools` 时显示空状态而不编造数字
  - 聊天请求通过 Cherry Cloud `/v1/chat/completions` 发出，携带 Bearer accessToken 与 Ed25519 设备签名（签名版本 v2、`Cherry-*` 请求头、`Idempotency-Key`）；accessToken 临近过期时自动用 refreshToken 轮换，`401 AUTH_REQUIRED` 自动刷新重放，`409 REQUEST_REPLAYED` 使用同一 Idempotency-Key 重放，`429 QUOTA_EXHAUSTED` 返回可读错误
  - 设备私钥、refreshToken、accessToken 只保存在服务端并整体 AES-256-GCM 加密，不返回给浏览器、不写入日志；可在工作区停用 Cherry Plus（保留登录）、同步模型与额度、退出登录（清除本地会话、额度快照并尽力撤销远端会话）
  - 当前仅同步 `endpoint_type = openai-chat-completions` 的已授权模型；Cherry Plus 不提供 Embeddings；不支持导入 Cherry Studio 桌面端已有的 `cherry-account.json`（必须通过本应用网页 OAuth 登录）

### 2. API 网关

- 兼容 OpenAI 的接口：
  - `POST /v1/chat/completions`（支持流式 SSE 与非流式）
  - `POST /v1/embeddings`（单个 / 批量字符串输入，支持 OpenAI 兼容 `/embeddings` 与 Gemini `batchEmbedContents` 上游）
  - `POST /v1/images/generations`（透传到 OpenAI 兼容 `/images/generations`，校验 `prompt` 与 `n` 1-10）
  - `POST /v1/audio/speech`（JSON 透传到 `/audio/speech`，返回音频字节与上游 Content-Type）
  - `POST /v1/audio/transcriptions`（multipart/form-data，重建表单后转发到 `/audio/transcriptions`）
  - `POST /v1/rerank`（转发到 OpenAI 兼容 `/rerank`，兼容 `results` / `data` 形状并归一化为 `{ object: "list", results: [{ index, relevance_score, document }] }`）
  - `POST /v1/documents/extract`（网关密钥鉴权的文档文本提取与 OCR：DOCX / XLSX / PPTX / HTML / PDF 文本层 / 扫描版 PDF 与 PNG / JPG / WEBP / BMP 图片）
  - `POST /v1/responses`（OpenAI Responses API 兼容：`instructions` / 字符串或消息 / `function_call` / `function_call_output` 输入、`tools`、`max_output_tokens`；非流式与 Responses SSE 事件流，支持文本与 `function_call` 输出项）
  - `GET /v1/skills`、`GET /v1/skills/:ref`（网关密钥鉴权的 Skills 分发接口）
  - `GET /v1/models`（返回「模型服务」中已开启「对外显示」的单模型与已启用的模型路由组；附带模型参数，见「模型元数据」）
- 界面展示的网关 Base URL（以及 MCP 聚合网关地址）由管理端请求地址推导：默认取请求的协议与 `Host`；当请求直接来自受信任的反向代理（默认回环 / 私有 / 链路本地地址，可用 `CHERRY_WEB_TRUSTED_PROXIES` 调整）时，采用 `X-Forwarded-Proto`（`http` / `https`）、`X-Forwarded-Host` 与 `X-Forwarded-Port`（主机未带端口且非默认端口时追加，多个值取第一个）。非法值会被忽略并回退到请求地址；来自非受信来源的转发头一律忽略。HTTPS 反向代理应覆盖这些头而不是透传客户端自带的同名头
- 模型路由（对全部对话类请求生效）：
  - 解析顺序：模型别名 → 已启用的模型路由组 → 已开启「对外显示」的单模型（支持普通模型 ID，或多供应商同名时使用 `providerId:modelId` 限定引用）；关闭「对外显示」的模型不可直接调用（返回 404 `model_not_found`），但可作为模型路由组成员调用；同名时启用中的模型路由组优先；旧客户端发送 `group:<组名>` 仍静默解析到模型路由组，但列表与界面不展示此前缀
  - 模型别名：客户端请求的 `model` 先按别名匹配并重写到对外显示的单模型或模型路由组（不能指向别名），别名不能与对外显示的模型或模型路由组重名
  - 重试与回退：仅在 408 / 429 / 5xx / 网络错误时对同一模型重试（每个模型最多 `retries` 次），重试耗尽后按顺序尝试回退模型（仅可选择已开启「对外显示」的单模型）；日志记录 `alias`、`attempts` 与 `fallbackUsed`
  - 默认输出上限：客户端传入 `max_tokens` / `max_completion_tokens`（Responses 为 `max_output_tokens`）时原样透传，不校验、不截断；未传时按解析到的真实模型「最大输出」自动补全（OpenAI 兼容 / Cherry Plus / Anthropic 上游补 `max_tokens`，Gemini 上游补 `generationConfig.maxOutputTokens`）；模型最大输出为空时不补、不设全局兜底默认值，由上游默认决定（OpenAI 兼容 / Cherry Plus / Gemini 不带该字段；`/v1/messages` 与 `/v1/responses` 仍按协议回退 4096，Anthropic 上游同样回退 4096）；模型路由组、重试与回退按每次实际命中的成员分别取值；上下文窗口不参与请求；定时任务、记忆抽取、连接探测与健康检查等内部调用不受影响
- 兼容 Anthropic Messages 的接口（Claude Code / Anthropic SDK 可直接接入）：
  - `POST /v1/messages`（支持流式 Anthropic SSE 事件与非流式；可路由到 OpenAI 兼容 / Anthropic / Gemini 任意上游协议）
  - `POST /v1/messages/count_tokens`（本地估算，不调用上游）
  - 支持文本、多模态图片、`system`、多轮历史、`tools` / `tool_choice`、`tool_use` 与 `tool_result`、`stop_sequences`、`temperature` / `top_p` / `max_tokens`
  - 返回标准 Anthropic 响应结构：`type: message`、`content`（`text` / `tool_use`）、`stop_reason`（`end_turn` / `max_tokens` / `tool_use` / `refusal`）、`usage.input_tokens` / `output_tokens` 与 `x-api-key` / Bearer 鉴权；错误统一为 Anthropic `{ type: "error", error: { type, message } }` 结构
- 网关密钥管理：创建、复制、轮转、重命名、启用 / 停用、删除；服务端保存 SHA-256 哈希并用 AES-256-GCM 加密保存密钥密文，可在「API 网关」与「密钥与权限」页随时复制明文（`GET /api/gateway/keys/:id/secret`，管理员令牌保护；旧版本仅保存哈希的密钥需先轮转一次）；轮转（`POST /api/gateway/keys/:id/rotate`）生成新密钥并立即让旧密钥失效，保留名称、启停、配额、MCP 权限与调用统计；可为每个密钥设置每日请求 / 每月 Token 配额（超限返回 429 `quota_exceeded`）与 MCP 工具级白名单
- 管理 API 鉴权（可选）：设置 `CHERRY_WEB_ADMIN_TOKEN` 后，管理界面显示登录页，除健康检查与登录接口外的所有 `/api/*` 都需携带管理员令牌；`/v1/*` 与 `/mcp` 不受影响
- 概览统计：总请求数、成功率、Token 消耗、可用模型数
- 快速接入示例：cURL（OpenAI / Anthropic）与 JavaScript
- 内置 **Playground**：仅列出对话模型与模型路由组（向量嵌入 / 重排序 / 图像生成 / 语音模型不会出现在对话选择器中，当前全为非对话模型时显示说明）；单模型模式下可选择模型、设置系统提示词、流式 / 非流式对话、停止生成、显示耗时与 Token 用量；「多模型对比」模式可选择 2-4 个模型，把同一提示词（与系统提示词）并行发送并排查看各自回复、耗时、Token 与错误；每个请求都会记入日志与累计用量
- **请求日志**：记录时间、状态、模型 / 供应商、密钥来源、接口类型（OpenAI / Anthropic / Responses）、流式与否、别名与重试 / 回退标记、耗时、Token（含缓存命中 Token）与预览 / 错误，支持按状态筛选、搜索和清空（最多保留最近 500 条）；界面上的 Token 统一以 K / M / B 紧凑显示
- **接口与前端性能**：`GET /api/gateway` 默认不返回请求日志（`?includeLogs=1` 时才返回，日志通过 `GET /api/gateway/logs` 单独获取），`GET /api/mcp/gateway` 同理；状态中的 `stats.totalPromptTokens` 用于概览缓存命中率；网关页仅打开「请求日志」标签时加载日志，后台轮询只刷新轻量状态；JSON / HTML / JS / CSS 响应启用 gzip / deflate 压缩（SSE 流式响应不压缩），带 hash 的 `/assets/*` 使用长期不可变缓存，`index.html` 使用 `no-cache`；前端保持已访问页面挂载并缓存 `/api/catalog`，切换页面不会重新下载 UI 或回到初始加载转圈，返回已访问页面时先显示已有内容并在后台静默刷新
- 模型寻址：`model` 填写已开启「对外显示」的模型 ID（重名时可用 `providerId:modelId` 指定供应商）、模型路由组名或模型别名；同名时启用中的模型路由组优先，同名单模型被覆盖；关闭「对外显示」的模型不可直接调用。Embeddings / 图像 / 语音 / Rerank 等非对话接口同样要求对应模型已开启「对外显示」（模型路由组仅支持对话接口）

### 3. MCP 服务器

- 支持三种传输方式：
  - `stdio`：本机子进程（command / args / cwd / env）
  - `sse`：远程 Server-Sent Events
  - `http`：Streamable HTTP（失败时自动回退尝试 SSE）
- 内置模板：内置演示服务器（离线可用）、Filesystem、Memory、Sequential Thinking、Playwright、Fetch、GitHub、DeepWiki（远程 HTTP）
- 支持手动配置、从模板创建、导入 `mcpServers` JSON（兼容 Cherry Studio / Claude Desktop 格式，可一次导入多个并返回逐条错误）
- 服务器卡片：连接状态、传输类型、启动命令或地址、错误摘要、工具 / 资源 / Prompt 数量，以及连接、断开、编辑、删除
- 详情抽屉：
  - 工具：按 `inputSchema` 自动生成表单（字符串 / 数字 / 整数 / 布尔 / 枚举 / JSON），在线调用并渲染文本、图片、音频、`structuredContent` 与原始响应
  - 资源：读取并展示文本、`text/markdown`、JSON 或图片类资源
  - Prompt：按声明的参数填写并获取渲染后的消息
  - 连接信息：服务端信息、启动配置、stderr 摘要、最近一次错误
- 附带离线演示 MCP 服务器 `server/demo-mcp.mjs`，提供 4 个工具、2 个资源、2 个 Prompt，用于快速验证整条链路

### 4. MCP 聚合网关

- 单一 Streamable HTTP MCP 端点 `POST/GET/DELETE /mcp`，无状态、JSON 响应；本地 Agent（Claude Code、Cursor、Cherry Studio 桌面端等）只需配置一个地址即可使用全部已接入的 MCP 服务器
- 鉴权复用 API 网关密钥：`Authorization: Bearer csw-...` 或 `x-api-key`；支持 CORS 预检
- 聚合范围：只包含「已启用且已连接」的服务器；服务启动时自动连接已启用的服务器，收到列表请求时还会等待尚未就绪的服务器完成连接（最多 `MCP_GATEWAY_WAIT_MS`，默认 20 秒）
- 命名空间：
  - 工具与 Prompt：`<服务器前缀>__<原名>`，例如 `demo__echo`、`demo__code_review`；前缀取自服务器名称（ASCII 化、最长 16 字符，重名自动加 `_2`；纯中文名称回退为 `mcp_<ID 后 4 位>`），原始名称中的 `__` 会被折叠为 `_`
  - 资源：改写为 `cherry-mcp://<服务器前缀>/<base64url(原 URI)>`，`resources/read` 时还原；工具描述与资源 / Prompt 名称统一加 `[服务器名称]` 前缀
- 按密钥授权：每个网关密钥有 `mcpAccess`：`all`（全部已启用服务器）、`none`（禁止访问 MCP，但仍可调用 `/v1` 模型接口）或服务器 ID 数组（仅所选服务器）；在「MCP 服务器」页的聚合网关卡片中即时修改
- 调用日志：记录最近 200 次 `tools/call`、`resources/read`、`prompts/get` 的时间、密钥、服务器、目标、状态、耗时、错误与结果预览，并累计每个密钥的 MCP 调用次数与最近使用时间；支持清空
- 界面卡片：端点地址与复制、启停开关、聚合统计、各服务器前缀与状态、密钥权限、Claude Code 与通用 `mcpServers` JSON 接入示例、最近调用日志
- 内置联网工具（无需安装 MCP 服务器，随聚合网关直接暴露给 Agent）：
  - `web_search`：网页搜索，支持 Tavily、Tavily Proxy（MCP）、Exa、博查 Bocha、Brave Search 与自建 SearXNG（Base URL 可覆盖为代理 / 兼容服务）；Tavily Proxy 默认连接 `https://tavily.xlan.xyz/mcp`，通过 Streamable HTTP MCP 的 `initialize` + `tools/call tavily-search` 检索（Bearer 令牌自动去掉多余 `Bearer ` 前缀，根地址自动补 `/mcp`）；返回编号结果列表与 `structuredContent.results`
  - `web_fetch`：抓取 http/https 网页并提取标题与可读正文，开箱可用；支持重定向跟踪、常见字符集（含 GBK）解码、`max_chars` 截断、二进制内容拒绝，以及针对本机 / 内网地址的 SSRF 防护（字面 IP 与 DNS 解析结果双重检查）
  - 在「MCP 服务器」页的「内置联网工具」卡片中启停、配置搜索服务、保存前测试搜索；搜索 API Key 加密保存；调用计入聚合网关日志（来源「内置联网工具」）
  - 另有内置记忆（`memory_*`）、Skills（`skill_*`）、Mini Apps（`mini_app_*`）等按各自服务开关自动暴露的内置工具，均无需安装 MCP 服务器
- 内置知识库工具（存在知识库且知识库服务启用时自动暴露给具备 MCP 访问权限的密钥）：
  - `knowledge_list`：列出知识库 ID / 名称 / 描述 / 文档与切片数量
  - `knowledge_search`：语义检索知识库片段，支持 `base_id` 限定知识库与 `top_k`（1-10）；返回知识库、文档标题、切片序号、相似度分数与正文；调用写入聚合网关日志（来源「内置知识库」）
- 内置记忆工具（记忆服务启用时自动暴露给具备 MCP 访问权限的密钥）：
  - `memory_add`（添加或按 `id` 原地更新记忆）、`memory_search`（语义检索，可按 `namespace` 限定）、`memory_list`（按命名空间列出）、`memory_delete`（按 ID 删除）；调用写入聚合网关日志（来源「内置记忆」）
- 内置技能工具（Skills 仓库启用且存在 Skill 时暴露）：`skill_list`（可按 `tag` 过滤）、`skill_get`（按 ID / 名称 / slug 获取完整内容）；调用写入聚合网关日志（来源「内置 Skills」），并可通过 `GET /v1/skills`、`GET /v1/skills/:ref` 分发
- 工具级权限：每个网关密钥除了 `mcpAccess`（服务器范围：`all` / `none` / 服务器 ID 数组）还支持 `mcpTools` 白名单（具体暴露工具名数组，`null` 或未设置表示不限制，空数组表示不允许任何工具）；未列入白名单的工具不会出现在 `tools/list`，调用返回未授权错误

### 5. 知识库与 Embeddings

- 全局 Embedding 模型：只列出可实际用于向量化的 Embedding 模型（已开启「对外显示」、OpenAI 兼容或 Gemini 协议、识别为向量嵌入用途；自动选择首个可用模型，如 `text-embedding-3-small`、`BAAI/bge-m3`、`gemini-embedding-*`），也可手动选择；`PATCH /api/knowledge` 会拒绝选择非 Embedding 模型；已有切片时禁止更换，需先清空文档
- 知识库管理：新建 / 重命名 / 删除知识库（名称唯一），删除知识库会级联删除文档与切片
- 文档入库：粘贴正文或读取文件（≤ 8 MB；`.docx` / `.xlsx` / `.pptx` / `.html` 由服务端提取正文，`.pdf` 提取文本层并在扫描件时自动 OCR，`.png` / `.jpg` / `.jpeg` / `.webp` / `.bmp` 通过 OCR 识别，`.txt` / `.md` / `.json` / `.csv` 等文本文件直接读取），按段落 / 句子边界滑动切分（默认 800 字符、重叠 150 字符），每批 32 片调用 Embedding 模型，单篇上限 120,000 字符；上游失败时不会落库
- 检索：余弦相似度 Top K（1-10），可限定知识库；返回知识库名、文档标题、切片序号、相似度与正文
- 界面：独立「知识库」页，包含 Embedding 模型与状态卡片、知识库 / 文档管理、检索测试面板

### 6. 记忆服务

- 跨 Agent 长期记忆：每条记忆包含 `namespace`、正文（≤ 4,000 字符）、可选标签（≤ 10 个）与向量；可按 `namespace` 隔离不同 Agent / 项目
- 与知识库共用同一个 Embedding 模型（可在「知识库」页或「记忆」页顶部选择器配置，两处均只列出筛选后的可用 Embedding 模型）；新增 / 更新记忆时生成向量，检索按余弦相似度返回 Top K
- 支持原地更新（`memory_add` 传入 `id`，更新正文并重算向量、保留或修改命名空间与标签）、按 ID 删除、按命名空间清空
- 总量上限 2,000 条；管理 API 与界面均不返回向量
- 界面：独立「记忆」页，包含服务开关、与知识库共用的 Embedding 模型选择器与状态、统计、添加记忆、按命名空间筛选 / 删除 / 清空、检索测试面板

### 7. 定时任务与 Webhook

- 常驻 cron 调度：支持 5 位（分 时 日 月 周）与 6 位（秒 分 时 日 月 周）表达式，支持 `*`、`*/n`、范围 `a-b`、列表与步长；使用服务器本地时区；最多 50 个任务
- 任务到点后使用所选网关模型执行一次非流式对话（`max_tokens` 1-8192，默认 1024），提示词支持模板变量 `{{date}}`、`{{time}}`、`{{datetime}}`、`{{taskName}}`
- 出站 Webhook：可选，每次运行结束（含失败）向指定 http/https 地址 POST 结果；支持 `webhookFormat`：`json`（通用 `task.completed` 事件）、`dingtalk` / `wecom`（`{ msgtype: "text", text: { content } }`）、`feishu`（`{ msg_type: "text", content: { text } }`），可直接对接钉钉 / 企业微信 / 飞书群机器人；投递失败记录在运行日志中，不影响模型运行状态
- 入站 Webhook：每个任务自带独立令牌，启用后可通过 `POST /hooks/<token>`（无需网关密钥 / 管理员令牌）触发；请求体可传 `{ "prompt": "..." }` 覆盖本次用户提示词
- 运行日志：记录最近 100 次定时 / 手动 / Webhook 触发的状态、耗时、token、输出或错误预览与 Webhook 投递结果；任务卡片展示上次输出、次数与下次执行时间
- 界面：独立「定时任务」页，包含统计、任务卡片（启停 / 立即运行 / 编辑 / 删除、入站地址复制、出站地址）、新建 / 编辑弹窗（cron 预设、模型选择、模板提示词、Webhook 设置）与运行日志

### 8. 提示词库（MCP Prompts）

- 提示词模板：名称（唯一，≤ 80 字符）、描述（≤ 500 字符）、正文（≤ 20,000 字符）、标签（≤ 8 个）；自动识别正文中的 `{{变量名}}`（支持中文、字母、数字、下划线、连字符）作为变量列表
- 启用后，所有模板以原生 MCP Prompt 暴露给聚合网关，名称为 `promptlib__<slug>`（slug 取名称 ASCII 部分，纯中文名称回退为 `p_<ID 后 4 位>`，重名自动加 `_2`），描述带 `[提示词库]` 前缀，变量作为可选参数
- `prompts/get` 时用传入参数替换 `{{变量}}`（未传的变量保留原占位符），返回一条 user 消息；调用写入聚合网关日志（来源「提示词库」）
- 管理 API：`GET/PATCH /api/prompts`、`POST /api/prompts`、`PATCH/DELETE /api/prompts/:id`；上限 200 条模板
- 界面：独立「提示词库」页，包含服务开关与统计、模板卡片（MCP 名称、标签、变量、正文预览与复制）、新建 / 编辑弹窗（实时识别变量）与删除确认

### 9. 模型路由与治理

- 模型别名（≤ 200 个）：别名与模型路由组名共用统一名称规则——中文、字母或数字开头，可含中文、字母、数字、单个空格与 `.` `_` `-` `/` `(` `)` `[` `]` `+` `@`（≤ 80 字符，不含冒号、连续空格，不能以空格结尾，首尾空格自动去除）；目标必须是已开启「对外显示」的单模型或已启用的模型路由组（同名时指向模型路由组），不能指向另一个别名；别名不能与对外显示的模型或模型路由组重名；管理 API `/api/aliases`（POST / PATCH / DELETE）
- 重试与回退：`retries`（0-5）对可重试错误（408 / 429 / 5xx / 网络错误）重试同一模型，重试间隔短暂退避；`fallbackEnabled` 开启后按 `fallbackModels`（≤ 10 个，仅可选择已开启「对外显示」的单模型）顺序尝试；输入类错误（400 / 401 / 404）不重试也不回退，主模型解析失败直接返回
- 生效范围：`/v1/chat/completions`、`/v1/messages`、`/v1/responses` 与 Playground；别名对所有解析模型的端点生效（含 Embeddings / 图像 / 语音 / Rerank，目标为对外显示的单模型时）
- 模型单价（≤ 200 条）：`{ model, inputPer1M, outputPer1M }` + `pricingCurrency`，仅用于费用估算（仍按真实模型 `providerId:modelId` 聚合用量）
- 用量统计（持久化累计）：请求数、成功数、输入 / 输出 Token、缓存读取（`cachedTokens`）、缓存写入（`cacheWriteTokens`）、推理 Token（`reasoningTokens`）；按模型（`providerId:modelId`）、按服务商、按本地日期与按模型按日（`byModelDay`，保留 90 天）聚合，并按当前模型单价估算费用；缓存命中率 = 缓存读取 ÷ 输入 Token，未缓存输入 = 输入 − 缓存读取
  - Token 来源：输入 = 未缓存输入 + 缓存读取 + 缓存写入；缓存读取来自 OpenAI / Cherry Cloud 的 `prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`、DeepSeek `prompt_cache_hit_tokens`、Anthropic `cache_read_input_tokens`、Gemini `cachedContentTokenCount`；缓存写入来自 Anthropic `cache_creation_input_tokens`；推理 Token 来自 `completion_tokens_details.reasoning_tokens` / `output_tokens_details.reasoning_tokens` / Gemini `thoughtsTokenCount`；流式与非流式都会解析
  - 性能样本（`perfSamples`，保留最近 2000 条成功请求）：完整响应耗时（全部成功请求）、首 Token 延迟（仅流式：从发起上游请求到首个输出增量，含 reasoning / thinking / tool_call）、模型生成速度（输出 Token ÷ 生成耗时：流式取完整耗时 − 首 Token 延迟，非流式取完整耗时；耗时 ≥ 50ms 且输出 Token > 0 为有效样本）、思考耗时（仅流式：首个思考增量到首个正式回答增量）；支持中位数（默认）/ 平均值 / P95 与按模型拆分
  - 显示格式：Token 数量统一使用 K / M / B 紧凑单位（如 `950`、`1.2K`、`12.3K`、`123K`、`1.2M`、`1.2B`，四舍五入进位如 `999,999 → 1.0M`），原始精确值保留在悬浮提示中
  - 历史兼容：旧数据库加载时从保留的网关日志回填 `byModelDay` 与 `perfSamples`（历史请求没有首 Token 延迟 / 思考耗时，缓存读取 / 缓存写入 / 推理按 0 计算）；累计 `totals` / `byModel` 保留全部历史
- 界面：「用量统计」为独立工作台页面，含「总览 / 构成 / 性能」三个子页：
  - 筛选栏：7 天 / 30 天 / 90 天 / 累计、上一周期 / 下一周期箭头（仅天数模式）、服务商与模型下拉（联动）
  - 总览：大数字指标（Tokens / 调用次数 / 费用切换）、日趋势柱状图（Tokens 为输入 / 输出堆叠，带 Y 轴刻度与日期）、调用（成功 / 失败）、费用说明、模型调用明细（点击打开抽屉展示按模型明细表）
  - 构成：Token 构成卡片（输入 / 输出大数字与占比条、未缓存输入 / 缓存读取 / 缓存写入 / 其中推理、缓存命中率）与用量分布（模型 / 服务商 × Tokens / 调用次数 / 费用，前 8 项 + 其他聚合）
  - 性能：响应性能卡片（首 Token 延迟 / 模型生成速度 / 完整响应耗时 / 思考耗时 + 有效样本数，中位数 / 平均值 / P95）与按模型性能拆分（可切换指标）
- 界面：「路由与单价」页分为「模型别名」「重试与回退」「模型单价」三个标签；别名目标选择器列出对外显示的单模型与模型路由组，回退选择器只列出对外显示的单模型

### 10. 总览、配额与审计

- 总览：`GET /api/overview` 汇总模型 / 网关 / MCP / 知识库 / 记忆 / 任务 / 提示词 / Skills / 别名计数、累计用量与最近审计；界面「总览」页为默认首页
- 密钥配额：每个网关密钥可设 `limits: { dailyRequests?, monthlyTokens? }`（0 或留空为不限），按本地日 / 本地月自动重置；`/v1/*` 鉴权时先检查配额，超限返回 429 `quota_exceeded`；配额只统计 `/v1` 请求，不影响 `/mcp`
- 管理审计：所有修改类 `/api/*` 请求（POST / PATCH / PUT / DELETE，除登录、搜索、测试与文档提取等只读用途）在响应后写入审计日志（方法、路径、状态、操作者、时间），不保存请求体，最多保留 500 条；未授权的写请求也会记录；`GET /api/audit`、`DELETE /api/audit/logs`
- 界面：「总览」页展示服务计数、用量概览卡片（累计 Token 与输入 / 输出构成条、缓存命中率 / 推理 Token / 缓存写入、近 14 天 Token 趋势、Top 3 模型分布、首 Token 延迟 / 生成速度 / 完整耗时中位数与有效样本数、「查看用量看板」跳转到 `路由与用量 → 用量与费用`）、密钥配额编辑（含今日 / 本月已用量）与最近审计列表

### 11. Skills 仓库

- Skill 记录：名称（唯一，≤ 80 字符）、slug（名称 ASCII 化、小写、最长 32 字符，纯中文回退 `s_<ID 后 4 位>`，重名加 `_2`）、描述（≤ 500 字符）、标签（≤ 10 个）、正文（≤ 100,000 字符）；上限 200 个
- 分发：聚合网关内置工具 `skill_list`（返回元数据，可按 `tag` 过滤）与 `skill_get`（按 ID / 名称 / slug 返回完整内容）；HTTP `GET /v1/skills`（元数据列表）与 `GET /v1/skills/:ref`（完整内容），均使用网关密钥
- 管理 API：`GET /api/skills`、`PATCH /api/skills`（`enabled`）、`POST /api/skills`、`PATCH|DELETE /api/skills/:id`
- 界面：独立「Skills」页（服务开关与统计、技能卡片与正文预览/复制、新建 / 编辑弹窗、删除确认）

### 12. IM 双向频道

- 两种频道类型（最多 30 个，名称唯一 ≤ 80 字符）：
  - `webhook`：通用入站频道，每个频道自带 `webhookToken`（`cht_...`），调用 `POST /channels/<webhookToken>/message` 即可触发模型并**同步返回回复**
  - `telegram`：Telegram Bot 长轮询频道，配置 `botToken` 与可选 `apiBaseUrl`（默认 `https://api.telegram.org`，可指向反向代理 / 自建 Bot API）；启用后服务端自动 `getUpdates` 拉取消息，调用模型后用 `sendMessage` 回复，默认每 2 秒轮询一次（`CHANNEL_POLL_MS` 可调）
- 模型与提示词：每个频道绑定一个网关模型引用（支持模型别名）与可选系统提示词（≤ 4,000 字符）；消息经 `handleChatRequest` 调用模型，复用别名、重试与回退，按 `api=openai`、`keyName=IM 频道：<频道名>` 写入 `/v1` 网关日志并计入累计用量
- 会话上下文：`sessionId`（Webhook 请求体字段，默认 `default`；Telegram 使用 `telegram:<chatId>`）相同的消息共享短期上下文，每个会话保留最近 12 条（用户 + 助手），每个频道最多保留 100 个会话；上下文只在内存中，服务重启后清空
- Webhook 请求：`POST /channels/<webhookToken>/message`，`{ "text": "你好", "sessionId": "demo" }`；响应 `{ ok: true, reply, sessionId, channelId }`；无效令牌 404 `invalid_channel_token`，频道停用 403 `channel_disabled`，空消息 / 过长（> 8,000 字符）400 `invalid_input`；该公开接口无需管理员令牌或网关密钥并开启 CORS
- 管理 API：`GET /api/channels`、`POST /api/channels`、`PATCH /api/channels/:id`、`DELETE /api/channels/:id`；`webhookToken` 创建时生成且不会改变；Telegram 频道的运行状态 `status`（`idle` / `polling` / `error`）不持久化
- 界面：独立「IM 频道」页（统计、频道卡片、启停开关、入站地址复制、在线发送测试消息弹窗、Telegram Bot Token / API 地址配置、最近回复与错误展示）

### 13. Mini Apps

- 单文件 HTML 小工具（最多 50 个，名称唯一 ≤ 80 字符，描述 ≤ 500 字符，HTML ≤ 200,000 字符）：`slug` 取自名称的 ASCII 部分（小写、连字符、≤ 32 字符；纯中文名称回退为 `app-<ID 后 4 位>`，重名自动加 `-2`、`-3`）；修改名称会重新生成 slug
- 公开托管：`GET /apps/<slug>` 原样返回 HTML，响应头带 `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads`（不含 `allow-same-origin`），应用运行在不透明源中，无法读取管理界面的 Cookie / localStorage；全局托管停用或单个应用停用时返回 404
- 管理 API：`GET /api/apps`、`PATCH /api/apps`（`{ enabled }`）、`POST /api/apps`、`PATCH /api/apps/:id`、`DELETE /api/apps/:id`
- 界面：独立「Mini Apps」页（全局托管开关与统计、应用卡片与公开地址复制、编辑 / 删除、沙箱 iframe 预览弹窗、新建时一键载入离线「今日清单」示例模板）
- 典型用法：提示词拼装器、计算器、清单工具、调用 `/v1` 模型接口的简易聊天页（页面内自行填写网关密钥；管理员令牌不会暴露给应用）

### 14. 备份与同步

- 快照格式：`{ format: "cherry-studio-web-backup", version: 1, exportedAt, data }`，包含供应商（含各模型的「对外显示」开关与元数据）、API 网关（开关、密钥含哈希 / 权限 / 配额、最近 500 条网关对话日志）、MCP 服务器、MCP 聚合网关开关、内置联网工具、知识库（文档 / 切片 / 向量）、记忆、定时任务（含最近运行结果）、提示词库、Skills、模型路由组配置、提供商自定义额度配置与已用计数、路由策略与别名、IM 频道（含 Bot Token / 频道令牌）、Mini Apps 及开关
- 不包含：WebDAV 配置与备份历史、管理审计日志、累计用量计数、任务运行日志、MCP 调用日志、Cherry Cloud 登录凭据与额度快照；导入后这些内容保持不变（Cherry Cloud 恢复备份后需重新网页登录）
- 本地快照：`GET /api/backup/export`（下载完整 JSON，密钥为明文，请妥善保管）、`POST /api/backup/import`（传 `{ snapshot }` 或直接传快照；校验格式与版本，逐字段清洗并覆盖本机配置，随后重启 Telegram 频道轮询）
- WebDAV 同步：`GET /api/backup` 返回配置状态与最近上传 / 恢复时间（不返回密码）；`PATCH /api/backup` 更新 `{ webdav: { url, username?, password?, filename? } }`，密码 AES-256-GCM 加密保存，`filename` 不能包含路径分隔符或 `..`（≤ 120 字符）
- 手动上传 / 恢复：`POST /api/backup/webdav/upload` 以 PUT 上传到 `<url>/<filename>`（配置了用户名 / 密码时使用 HTTP Basic，超时 20 秒）；`POST /api/backup/webdav/download` 下载并导入后恢复配置、重启频道轮询；结果与时间记录在 `lastBackupResult` / `lastBackupAt` / `lastRestoreAt`
- 界面：独立「备份与同步」页（WebDAV 配置与一键上传 / 恢复、本地快照导出 / 文件导入、导入前内容摘要确认、备份内容清单与安全提示）

### 15. 模型路由组与自动故障转移

- 模型路由组可将多个供应商的模型聚合成一个统一对外模型 ID（与别名共用统一名称规则：中文、字母或数字开头，可含中文、字母、数字、单个空格与 `.` `_` `-` `/` `(` `)` `[` `]` `+` `@`，≤ 80 字符，不含冒号、连续空格，不能以空格结尾）
- 每个模型路由组最多 20 个成员，成员来自任意已启用供应商的模型（`providerId:modelId`，可跨供应商，**不要求开启「对外显示」**——可在「模型服务」关闭单模型的对外显示，只通过模型路由组对外提供）；组名可与单模型同名（同名时已启用的模型路由组优先并覆盖单模型，停用 / 删除后单模型自动恢复），不能与别名重名。最多 50 个模型路由组
- 选择策略：
  - `priority`：按 `priority`（1-100，越小越优先）升序尝试，同优先级按 `weight` 降序；编辑弹窗中拖动成员调整顺序时优先级自动按 `1..N` 重新编号（第一行优先级 1，第二行 2，依次类推），新增 / 删除成员后同样自动重排
  - `weighted`：在可用成员中按 `weight`（1-100）无放回加权随机，失败后从剩余成员继续按权重选择
  - `round_robin`：可选开关 `roundRobin.enabled` 与配置 `roundRobin.weighted`；启用时为等权轮询或平滑加权轮询，关闭后回退为优先级顺序
- 执行策略：每次尝试独立超时 `timeoutMs`（1000-180000）；同一成员最多重试 `retries`（0-5）次，退避 `retryBackoffMs`（0-5000，按尝试次数递增）；`retryOn` 可配置 `timeout` / `rate_limit` / `server_error` / `network`，`failoverOn` 额外支持 `auth`（401/403）与 `not_found`（404）；`400 / 413 / 422` 请求错误不重试、不切换、不计熔断
- 熔断器（默认开启，按组 + 成员独立）：`failureThreshold`（1-20）、`failureWindowMs`、`cooldownMs`（500-600000）、`halfOpenMaxAttempts`；冷却后半开探测，成功关闭熔断，失败重新打开
- 主动健康检查（默认关闭）：`enabled`、`intervalMs`、`timeoutMs`、`failureThreshold`、`prompt`（默认 `ping`）；开启后按间隔对成员发起 `max_tokens: 1` 的极小对话探测，连续失败标记 `unhealthy` 并被跳过，恢复后重新参与；也可在页面手动触发检查
- 全部成员不可用时返回 `503 model_group_unavailable`；流式请求的故障转移只发生在响应头返回之前（流中途断开无法重新切换，仅记录错误与监控）
- 运行监控：组级累计请求 / 成功 / 失败 / 故障转移次数与成功率 / 尝试次数 / Token；成员级尝试 / 成功 / 失败 / 超时 / 限流 / 平均耗时 / 最近错误 / 健康与熔断状态 / 最近成功失败时间；每组保存最近 50 条事件（故障转移、熔断打开 / 半开、额度耗尽、健康检查等）；统计与事件持久化，熔断 / 半开与健康状态为运行时状态（重启后重置）
- 提供商额度熔断：成员所属提供商自定义额度耗尽时自动跳过该成员并触发故障转移，成员状态显示「额度熔断 / 额度用尽」及重置说明，记录 `quota_exhausted` 事件；额度层到达重置时间或调整额度后自动恢复可用，独立于熔断器开关
- 请求日志扩展：`modelGroup: { id, name, strategy, selectedMember, failoverUsed, failoverCount, attempts: [{ memberId, model, attempt, status, httpStatus, durationMs, timedOut, reason, error }] }`；实际成员仍计入原用量看板，模型路由组页面提供组级监控
- 统一接口：`/v1/chat/completions`、`/v1/messages`、`/v1/responses`、Playground、定时任务、IM 频道均可使用模型路由组；`GET /v1/models` 与 `/api/gateway` 只列出已启用模型路由组的普通组名（每个名称一次，不含 `group:` 前缀；旧客户端发送 `group:<组名>` 仍静默兼容）；模型路由组没有自身元数据，模型列表中的组条目取当前可用成员模型在「模型服务」里的设定参数
- 管理 API：`GET /api/model-groups`（含 runtime 监控与可选成员 `realModels`）、`POST /api/model-groups`、`PATCH /api/model-groups/:id`（更新会重置该组运行时熔断 / 健康状态与轮询计数）、`DELETE /api/model-groups/:id`、`POST /api/model-groups/:id/health-check`、`POST /api/model-groups/:id/reset`
- 界面：「模型路由组」页（`#/groups`，旧 `#/exposed` 自动重定向）左侧为模型路由组列表，右侧分「概览监控」（组级与成员级统计、健康 / 熔断状态、最近事件）与「成员与策略」（成员表、选择 / 超时 / 重试 / 熔断 / 健康检查配置摘要）两个标签，支持立即健康检查、重置熔断、启用开关与新建 / 编辑弹窗（基础与成员 / 容错与监控双 Tab）；成员行左侧拖拽手柄支持鼠标与触屏拖动调整顺序（也可聚焦后按上下方向键），优先级按行顺序自动编号；添加成员选择器可点击查看全部可添加模型，输入关键词即时按供应商 / 模型 ID 筛选（清空恢复全部），支持方向键 / Enter / Esc；API 网关请求日志展示模型路由组徽章、故障转移次数与每次成员尝试明细

---

## 界面布局

- 固定宽度可折叠单层分组侧边栏（展开 `244px` / 折叠 `68px` 图标栏，状态保存在 `localStorage`），按用户心智分为 5 个分组：工作台（总览 / 用量统计）、模型与网关（模型服务 / 模型路由组 / API 网关 / 密钥与权限 / 路由与单价）、能力与工具（MCP 与联网 / 知识库 / 长期记忆 / 提示词库 / Skills）、自动化与扩展（定时任务 / IM 频道 / Mini Apps）、系统（审计日志 / 备份与同步）；支持顶部 `⌘K` / `Ctrl+K` 快速跳转搜索；直接访问 `#/groups` 等 Hash 路由、浏览器前进 / 后退自动同步高亮（旧 `#/exposed` 自动跳转到 `#/groups`）
- 「模型服务」页为左列表 + 右工作区：左侧顶部是「账号 → Cherry Plus」，下方是模型提供商列表（显示协议与 `对外/总计` 模型数）；右侧供应商详情分「模型管理」（默认：支持全部 / 对外显示 / 不对外显示筛选、搜索、上游获取、手动添加、同步全部与批量操作；每行提供闪电图标测试单个模型连接并展示耗时、编辑元数据弹窗、「对外」显示开关与删除）、「额度与倍率」（小时 / 周 / 月嵌套额度上限、下次重置时间、当前周期进度与重置倒计时，逐模型倍率设置与批量设为 1）与「连接设置」（显示名称、协议、API Key、Base URL、测试连接、保存、删除）三个标签；Cherry Plus 工作区展示用量额度进度条、自定义额度与倍率面板，每个已授权模型卡片同样提供闪电连接测速、编辑元数据与「对外」显示开关
- 「模型路由组」页为左列表 + 右工作区：左侧为模型路由组列表（状态徽章、策略、成员数与请求数）；右侧分「概览监控」「成员与策略」两个标签；新建 / 编辑弹窗拆分为「基础与成员」与「容错与监控」两个标签，成员行可拖动排序（优先级自动 1…N），成员选择器可输入关键词筛选全部已启用供应商模型（关闭「对外显示」的标为 `（仅内部）`）
- 宽屏（≥ 1280px）左右分栏并让左侧列表吸顶；1024px 等中等宽度改为列表在上、详情在下，避免详情被挤压；页面均无横向溢出

---

## 技术栈

- 后端：Node.js + TypeScript（`tsx` 直接运行）、[Hono](https://hono.dev/) + `@hono/node-server`
- Cherry Plus 登录：Node.js 内置 `crypto`（Ed25519、PKCE、HMAC-SHA256）与本地一次性 HTTP 回调接收器，无额外第三方依赖
- 前端：React 19 + Vite 8 + Tailwind CSS v4 + `lucide-react`
- MCP：[`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk)
- 供应商目录：`@cherrystudio/provider-registry`
- 文档解析与 OCR：`pdfjs-dist`（PDF 文本层与页面渲染）、`@napi-rs/canvas`（PDF 栅格化）、`tesseract.js` + `@tesseract.js-data/eng` / `@tesseract.js-data/chi_sim`（离线 OCR）
- 存储：单文件 JSON（`data/db.json`，原子写入）

```
cherry-studio-web/
├─ server/                 # 后端源码
│  ├─ index.ts             # Hono 路由、/v1 网关、静态托管
│  ├─ catalog.ts           # 预设供应商、模型 ID 规则与排序
│  ├─ store.ts             # JSON 持久化
│  ├─ security.ts          # AES-256-GCM 加解密、网关密钥生成、管理员令牌校验
│  ├─ providerOverride.ts  # 逐模型提供商重写校验、加密字段与请求 Header / Body / 路径合并
│  ├─ errors.ts            # GatewayError
│  ├─ demo-mcp.mjs         # 离线演示 MCP 服务器
│  ├─ services/
│  │  ├─ llm.ts            # OpenAI / Anthropic / Gemini / Cherry Cloud 协议适配与单模型连接测速
│  │  ├─ cherryCloud.ts    # Cherry Plus（Cherry Cloud 网页 OAuth、设备签名、模型同步、聊天请求）
│  │  ├─ gateway.ts        # 网关鉴权、模型解析、日志
│  │  ├─ anthropic.ts      # Anthropic Messages 兼容（/v1/messages、流式事件转换、count_tokens）
│  │  ├─ mcp.ts            # MCP 连接、工具、资源、Prompt、导入
│  │  ├─ mcpGateway.ts     # MCP 聚合网关（命名空间、授权、/mcp 端点、内置工具、日志）
│  │  ├─ webTools.ts       # 内置联网工具（多提供商网页搜索、带 SSRF 防护的网页抓取与正文提取）
│  │  ├─ knowledge.ts      # 知识库（切片、批量 Embedding、余弦检索、模型选择）
│  │  ├─ memory.ts         # 长期记忆（命名空间、标签、向量检索、更新与删除）
│  │  ├─ tasks.ts          # 定时任务（cron 解析与调度、模型执行、Webhook 投递 / 入站触发 / IM 格式）
│  │  ├─ promptLibrary.ts  # 提示词库（变量提取、模板渲染、MCP Prompts 暴露）
│  │  ├─ skills.ts         # Skills 仓库（SKILL.md 内容管理、slug、MCP / HTTP 分发）
│  │  ├─ routing.ts        # 模型路由与治理（别名、重试 / 回退、单价与用量看板）
│  │  ├─ realModels.ts     # 真实模型解析（区分对外显示与模型路由组内部成员）
│  │  ├─ modelGroups.ts    # 模型路由组（优先级 / 权重 / 轮询、故障转移、熔断与健康检查）
│  │  ├─ responses.ts      # OpenAI Responses API 兼容（请求 / 流式事件转换）
│  │  ├─ channels.ts       # IM 双向频道（Telegram 长轮询、通用入站 Webhook、会话上下文）
│  │  ├─ miniApps.ts       # Mini Apps（单文件 HTML 管理、slug、CSP 沙箱托管）
│  │  ├─ backup.ts         # 备份与同步（快照导出 / 导入、WebDAV 上传与恢复）
│  │  └─ docExtract.ts     # 文档文本提取（DOCX / XLSX / PPTX / HTML / PDF 文本层 + OCR）
├─ shared/types.ts         # 前后端共享类型
├─ shared/modelKind.ts     # 模型用途识别（对话 / 向量 / 重排 / 图像生成 / 语音识别 / 语音合成）与默认接口
├─ src/                    # React 前端
│  ├─ navigation.ts        # 侧边栏分组、页面、路由与图标元数据
│  ├─ pages/               # 总览 / 用量统计 / 模型服务 / 模型路由组 / API 网关 / 密钥与权限 / 路由与单价 / MCP 与联网 / 知识库 / 长期记忆 / 提示词库 / Skills / 定时任务 / IM 频道 / Mini Apps / 审计日志 / 备份与同步
│  └─ components/          # 通用 UI 组件
├─ scripts/smoke.mjs       # 端到端冒烟测试
└─ data/                   # 运行时生成：db.json、.secret.key
```

---

## 快速开始

环境要求：Node.js 20+（开发时使用 24.18）与 pnpm。

```powershell
cd cherry-studio-web
pnpm install
```

### 方式 A：开发模式（热更新）

```powershell
pnpm dev
```

- 前端：http://localhost:5173
- 后端：http://127.0.0.1:8787
- Vite 会把 `/api` 与 `/v1` 代理到后端

也可以分开启动：`pnpm dev:server` 与 `pnpm dev:web`。

### 方式 B：生产模式（单端口）

```powershell
pnpm build
pnpm start
```

打开 http://127.0.0.1:8787 即可使用完整界面、管理 API 与 OpenAI 兼容网关。

### 5 分钟上手建议

1. 在「模型服务」点击 **添加提供商**，选择预设或「自定义提供商」，填写 API Key（本地 Ollama 可留空）与 Base URL，保存后可 **测试连接**、**从上游获取** 模型；在「模型列表」中点击模型行右侧的闪电图标可测试单模型连接并查看耗时，通过「对外」开关控制是否直接出现在 `/v1/models`（关闭仅不对外显示，仍可加入模型路由组）。如需使用 Cherry Plus 订阅模型，可在同页左侧列表点击 **Cherry Plus** 完成网页授权，授权后的模型默认开启对外显示
2. 在「模型路由组」点击 **新建模型路由组** 创建高可用组（如 `chat-pro`），将多个供应商的模型（包括关闭了「对外显示」的内部模型）组合在一起，配置优先级 / 权重 / 轮询、超时与重试、熔断及可选的主动健康检查
3. 在「密钥与权限」或「API 网关」点击 **创建密钥**，复制新密钥（之后也可在列表随时复制或轮转）；在「API 网关」的 **Playground** 里选择已对外显示的对话模型或模型路由组即可直接对话（非对话模型会出现在可用模型列表中，点击「测试」直接探测对应接口），或切到 **多模型对比** 并排比较 2-4 个模型，也可以在 **快速接入** 中复制 cURL / JS 示例
4. 在「MCP 与联网」点击 **一键添加演示服务器**，连接成功后打开 **详情与调用**，试用 `roll_dice` 工具、读取 `demo://about` 资源、获取 `code_review` Prompt；在「聚合网关」标签复制 `/mcp` 端点，把 Claude Code 或通用 `mcpServers` JSON 粘贴到本地 Agent 即可统一调用
5. 在「知识库」新建知识库并粘贴文本或点击「读取文档 / 图片」入库（需先在「模型服务」中保留一个开启对外显示的 Embedding 模型，如 `text-embedding-3-small` 或 `BAAI/bge-m3`，列表只显示识别为向量嵌入的模型；支持 Word / Excel / PPT / HTML / PDF / 图片 OCR / 文本文件），在「检索测试」验证召回；Agent 连接 `/mcp` 后即可调用 `knowledge_list` / `knowledge_search` 做语义检索
6. 在「长期记忆」页查看 Embedding 模型状态并手动添加几条记忆，在「检索测试」验证召回；Agent 连接 `/mcp` 后即可通过 `memory_add` / `memory_search` / `memory_list` / `memory_delete` 读写长期记忆
7. 在「定时任务」新建一个任务（如每天 9 点、提示词带 `{{date}}`），点击播放按钮立即运行验证模型输出与 Webhook 投递；需要外部触发时开启入站 Webhook 并复制 `/hooks/<token>` 地址；填写钉钉 / 企业微信 / 飞书群机器人地址时选择对应的出站格式
8. 在「提示词库」新建带 `{{变量}}` 的模板并保持启用；Agent 连接 `/mcp` 后可在 `prompts/list` 看到 `promptlib__*`，并用 `prompts/get` 传入变量取值
9. 在「总览」与「用量统计」查看各服务状态与 Token / 延迟统计；在「密钥与权限」设置每日 / 每月配额与 MCP 权限；在「路由与单价」添加模型别名、配置重试与回退及费用单价；在「Skills」创建技能包供 Agent 取用
10. 在「IM 频道」新建 Webhook 或 Telegram 频道并绑定对外显示的模型或模型路由组，复制入站地址或填写 Bot Token 并点击「测试消息」验证收发；在「Mini Apps」新建单文件 HTML 小工具并打开公开地址；在「备份与同步」配置 WebDAV 或导出 / 导入完整快照

---

## 管理接口鉴权

默认不启用管理鉴权（视为本机可信环境）。如需把管理界面开放到局域网或远程，启动前设置管理员令牌：

```powershell
$env:CHERRY_WEB_ADMIN_TOKEN = "请换成足够长的随机令牌（建议 32 位以上）"
$env:HOST = "0.0.0.0"
pnpm start
```

启用后：

- 打开网页会先看到管理登录页；输入 `CHERRY_WEB_ADMIN_TOKEN` 的令牌后进入。令牌只保存在当前浏览器 localStorage，并随管理 API 请求以 `Authorization: Bearer <令牌>` 发送；侧边栏最左侧图标栏底部可退出管理登录
- 除 `GET /api/health`、`GET /api/auth/status`、`POST /api/auth/login` 外，所有 `/api/*` 都要管理员令牌（`Authorization: Bearer <令牌>` 或 `x-admin-token: <令牌>`）；缺失返回 401 `admin_auth_required`，错误或已轮换的令牌返回 401 `admin_token_invalid`，界面会自动回到登录页
- `/v1/*`、`/mcp`、`/api/health` 以及静态前端资源不需要管理员令牌；模型网关与 MCP 聚合网关继续只认各自的网关密钥，本地 Agent 的接入方式不变
- 管理员令牌只从环境变量读取，服务端不保存明文，比较时对两边做 SHA-256 后常量时间比对；修改令牌并重启服务后旧令牌立即失效
- 未设置 `CHERRY_WEB_ADMIN_TOKEN` 且 `HOST` 不是回环地址（`127.0.0.1` / `localhost` / `::1`）时，启动日志会打印警告

curl 调用管理 API 示例：

```powershell
curl http://127.0.0.1:8787/api/providers -H "Authorization: Bearer $env:CHERRY_WEB_ADMIN_TOKEN"
# 或者：-H "x-admin-token: $env:CHERRY_WEB_ADMIN_TOKEN"
```

---

## 使用网关

```powershell
# 非流式
curl http://127.0.0.1:8787/v1/chat/completions `
  -H "Authorization: Bearer csw-你的网关密钥" `
  -H "Content-Type: application/json" `
  -d '{"model":"模型ID","messages":[{"role":"user","content":"你好"}]}'

# 流式
curl -N http://127.0.0.1:8787/v1/chat/completions `
  -H "Authorization: Bearer csw-你的网关密钥" `
  -H "Content-Type: application/json" `
  -d '{"model":"模型ID","stream":true,"messages":[{"role":"user","content":"你好"}]}'

# 模型列表
curl http://127.0.0.1:8787/v1/models -H "Authorization: Bearer csw-你的网关密钥"
```

任何 OpenAI 兼容客户端只需填写 Base URL `http://127.0.0.1:8787/v1` 与网关密钥即可接入。当多个供应商存在同名模型时，请使用「供应商ID:模型ID」调用（供应商 ID 可在供应商详情中看到）。

---

## 使用 Anthropic Messages 接口

`/v1/messages` 兼容 Anthropic Messages API，Claude Code、Anthropic SDK 或其他只认 Anthropic 协议的 Agent 都可以把本网关当作 Anthropic 服务使用；上游可以是任意已配置的供应商协议（OpenAI 兼容 / Anthropic / Gemini）。

```powershell
# Claude Code：把 Base URL 指向本网关，模型填写网关中已启用的模型 ID 或 providerId:modelId
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "csw-你的网关密钥"   # 等价于 Authorization: Bearer，也可以改用 ANTHROPIC_API_KEY（x-api-key）
$env:ANTHROPIC_MODEL = "mock-chat"
claude
```

```powershell
# cURL 验证（非流式；加 "stream": true 返回 Anthropic SSE 事件流）
curl http://127.0.0.1:8787/v1/messages `
  -H "Content-Type: application/json" `
  -H "x-api-key: csw-你的网关密钥" `
  -H "anthropic-version: 2023-06-01" `
  -d '{
    "model": "mock-chat",
    "max_tokens": 512,
    "system": "你是一个乐于助人的助手。",
    "messages": [{ "role": "user", "content": "你好" }]
  }'
```

说明与当前限制：

- 关键转换：Anthropic 请求会被转换为内部 OpenAI 形态再交给对应上游适配器；返回时再转回 Anthropic `message`。文本、图片（base64 / URL）、`tools`（`input_schema` → function tool）、`tool_choice`（`auto` / `any` / `none` / `tool`）、`tool_use` / `tool_result` 多轮历史、`stop_sequences`、`temperature` / `top_p` / `max_tokens` 均已支持
- 流式：输出标准 Anthropic 事件序列（`message_start` → `content_block_start` / `content_block_delta` / `content_block_stop` → `message_delta` → `message_stop`，异常时为 `error`）；文本实时流式，工具调用在流结束时以完整 `tool_use` 块 + `input_json_delta` 一次性下发；`message_delta.usage` 同时带 `output_tokens` 与 `input_tokens`（`message_start` 阶段无法预知输入 Token，先填 0）
- `count_tokens` 为本地粗略估算（按字符类型加权），不调用上游，也不需要上游支持
- `thinking` / `redacted_thinking` 请求配置与响应中的 `reasoning_content` 暂不转发；`document` 仅支持文本内容（base64 PDF 会以占位文本跳过）；不支持 prompt caching、service tiers、自定义 `anthropic-beta` 功能与企业级请求头
- 模型名必须与网关中已启用的模型 ID 一致（或使用 `providerId:modelId`），也可以使用「路由与用量」页配置的模型别名（例如把 Claude 官方模型名映射到网关模型）；同样可以直接通过 `ANTHROPIC_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL` 指定网关模型
- 日志中 Anthropic 请求的 `api` 字段为 `anthropic`，失败同样记录并计入密钥调用次数；`count_tokens` 不写日志

---

## Responses API、路由治理、可观测与 Skills

### 1. OpenAI Responses API（`POST /v1/responses`）

- 请求：`model`、`input`（字符串或消息 / `function_call` / `function_call_output` 项数组）、`instructions`、`tools`（`{ type: "function", name, description, parameters }`）、`tool_choice`（`auto` / `none` / `required` / 指定函数）、`max_output_tokens`、`temperature`、`top_p`、`stream`
- 非流式返回 `{ id: "resp_…", object: "response", status: "completed", model, output: [message | function_call], usage: { input_tokens, output_tokens, total_tokens, … } }`；流式返回 Responses SSE 事件：`response.created` → `response.output_item.added` / `response.output_text.delta` / `response.output_text.done` / `response.content_part.*` / `response.function_call_arguments.delta|done` / `response.output_item.done` → `response.completed`（每个事件带递增的 `sequence_number`，异常时为 `error` 事件）
- 文本实时流式；函数调用在流结束时以完整参数一次性下发；`store` / `previous_response_id` 不生效（网关无服务端会话状态）；`reasoning` 与非 function 类型的内置工具会被忽略
- 与 chat / messages 共用模型解析（别名）、重试与回退，并在 `/v1` 日志中标注 `api=responses`

### 2. 模型路由与治理

- 别名：`POST /api/aliases` `{ alias, target }`、`PATCH /api/aliases/:id`、`DELETE /api/aliases/:id`；`GET /api/routing` 返回 `{ aliases, settings }`
- 策略：`PATCH /api/routing` `{ retries?, fallbackEnabled?, fallbackModels?, pricingCurrency?, pricing? }`；回退模型保存时归一化为 `providerId:modelId`
- 例如把 Claude Code 默认模型名映射到网关模型：添加别名 `claude-sonnet-4-5-20250929 → providerId:mock-chat` 后，客户端无需设置 `ANTHROPIC_MODEL` 即可直接调用
- 用量统计：`GET /api/usage` 无参数返回累计视图 `{ totals, cost, currency, byModel, byDay, byProvider, performance, facets }`；查询参数 `days=7|30|90`（支持 1-90）、`offset`（0=本期，1=上一周期…）、`providerId`、`modelKey`、`stat=median|mean|p95` 返回指定窗口与筛选后的同一结构，并附带 `range: { days, offset, from, to }`（本地日期 `YYYY-MM-DD`）；窗口模式下 `byDay` 按天补零，`byDay[].cost` 为按单价估算的当日费用
- 用量结构：`UsageBucket = { requests, successRequests, promptTokens, completionTokens, cachedTokens, cacheWriteTokens, reasoningTokens }`；`byModel[]` 另含 `model, providerId, modelId, cost`；`byProvider[]` 另含 `providerId, providerName, cost`；`performance = { stat, overall, byModel[] }`，每项指标为 `{ value, samples }`（`ttftMs` / `durationMs` / `thinkMs` 为毫秒，`speed` 为 Token/秒）；`facets` 为未筛选的服务商 / 模型下拉选项
- 界面：「路由与用量」页（别名、重试 / 回退、单价与用量统计面板）；「总览」页内嵌用量概览卡片，可跳转 `#/routing?tab=usage`

### 3. 配额、审计与总览

- 密钥配额：`PATCH /api/gateway/keys/:id` `{ limits: { dailyRequests, monthlyTokens } }`（传 `0` / `null` 清除）；`GET /api/gateway` 的 `keys[].quotaUsage` 返回 `{ day, month, dayRequests, monthTokens }`
- 审计：`GET /api/audit`、`DELETE /api/audit/logs`；只记录修改类 `/api/*` 请求，不记录请求体；不记录的路径包括 `/api/auth/*`、`/api/gateway/chat`、`/api/memory/search`、`/api/knowledge/search`、`/api/web-tools/test`、`/api/documents/extract`
- 总览：`GET /api/overview` → `{ counts, usage, audit }`
- 界面：「总览」页（默认首页）展示服务计数、密钥配额编辑与最近管理操作审计

### 4. Skills 仓库与 MCP 工具白名单

- Skill 管理：`GET/PATCH /api/skills`、`POST /api/skills`、`PATCH|DELETE /api/skills/:id`
- Agent 侧：MCP 工具 `skill_list` `{ tag? }`、`skill_get` `{ name }`（ID / 名称 / slug 均可）；或 HTTP `GET /v1/skills`、`GET /v1/skills/:ref`（网关密钥）
- 工具级白名单：`PATCH /api/gateway/keys/:id` `{ mcpTools: ["web_search", "provider_slug__echo"] }`；`null` 清除限制；空数组不允许任何工具；白名单同时作用于内置工具与 MCP 服务器工具，不影响 resources / prompts 与提示词库 Prompts
- 界面：「Skills」页；MCP 服务器页聚合网关卡片中每个密钥新增「工具权限」弹窗（勾选允许的工具、全选 / 清空）

### 5. 多模型对比 Playground

- API 网关页 Playground 内置「单模型 / 多模型对比」切换（至少 2 个可用模型时显示）；对比模式可勾选 2-4 个模型，输入一条提示词后并行请求 `/api/gateway/chat`（固定流式 SSE），按模型列并排展示实时回复、耗时、供应商与 Token 用量、错误信息
- 每轮独立发送（仅附带系统提示词，不携带历史），可随时停止全部生成或清空对比记录；取消某个模型不影响其他模型
- 每个模型的请求独立记入网关日志（`keyName=Playground`）并累计用量，同样受模型别名、重试与回退策略作用

### 6. IM 双向频道

- 管理 API：`GET /api/channels` → `{ channels }`；`POST /api/channels` `{ name, type: "webhook" | "telegram", model, systemPrompt?, enabled?, botToken?, apiBaseUrl? }` → 201；`PATCH /api/channels/:id`（字段可选，不传 `botToken` 保持原 Token）；`DELETE /api/channels/:id`
- 入站 Webhook（公开，无需管理员 / 网关密钥）：`POST /channels/<webhookToken>/message`，`{ text, sessionId? }` → `{ ok: true, reply, sessionId, channelId }`；`sec-fetch` 无关，支持 CORS 预检
- Telegram 设置：`type=telegram` 创建时必须提供 `botToken`；轮询状态会体现在 `GET /api/channels` 的 `status`（`idle` / `polling` / `error`）；轮询间隔由 `CHANNEL_POLL_MS` 控制（默认 2000 毫秒，最小 50）；服务关闭（SIGINT / SIGTERM）时停止所有轮询
- 错误处理：模型解析失败、上游失败或网络异常会把可读错误写入频道 `lastError` 并返回 502 `channel_model_error`；成功回复后清空 `lastError` 并更新 `lastReply`、`messageCount`、`lastMessageAt`
- 界面：「IM 频道」页；频道调用会出现在 API 网关请求日志中（`keyName` 形如 `IM 频道：客服助手`）

### 7. Mini Apps

- 管理 API：`GET /api/apps` → `{ enabled, apps }`；`PATCH /api/apps` `{ enabled }`；`POST /api/apps` `{ name, description?, html, enabled? }` → 201；`PATCH /api/apps/:id`；`DELETE /api/apps/:id`
- 公开托管：`GET /apps/<slug>` 返回 `text/html; charset=utf-8` + `Cache-Control: no-store` + CSP sandbox（不含 `allow-same-origin`）；全局停用或应用停用 / 不存在均返回 404
- **MCP 管理工具（全局启用 Mini Apps 时暴露）**：
  - `mini_app_list`：列出所有应用元数据（ID、名称、slug、描述、启用状态、公开地址、更新时间与 HTML 字符数，不返回 HTML 正文）
  - `mini_app_get`：按 `id` 或 `slug` 返回应用详情与完整 HTML（供 AI 读取后修改）
  - `mini_app_create`：`{ name, html, description?, enabled? }` 创建单文件 HTML 应用并返回 `id` / `slug` / 公开地址
  - `mini_app_update`：按 `id` 或 `slug` 修改 `name` / `description` / `html` / `enabled`（至少一项；改名会重新生成 slug / 公开地址，返回 `slugChanged` 与新地址）
  - `mini_app_delete`：按 `id` 或 `slug` 删除应用，公开地址立即失效
  - 复用现有校验（名称唯一、HTML ≤ 200000 字符、最多 50 个应用）；受密钥 `mcpAccess` 与 `mcpTools` 白名单控制，可只放开 `mini_app_list` 等读工具；调用写入聚合网关日志（`serverId: builtin:mini-apps`，来源「内置 Mini Apps」），日志只记录应用名、slug、操作与 HTML 长度，不记录完整 HTML；全局停用 Mini Apps 或 MCP 网关后工具不可见
- 界面：独立「Mini Apps」页；卡片可复制公开地址、新窗口打开（走 `/apps/<slug>`，由响应头 CSP sandbox 强制隔离），弹窗内 iframe 预览使用 `data:` URL：应用运行在不透明源（无法访问管理界面存储 / DOM），同时避免部分 Chromium 版本对嵌套沙箱 iframe 出现布局视口放大 2 倍的问题（CSP `sandbox` 无法通过 `<meta>` 生效且会触发控制台告警，因此预览不依赖它；公开访问的安全边界始终由响应头保证）。新建时可一键填入离线示例模板

### 8. 备份与同步

- 状态与配置：`GET /api/backup` → `{ webdav: { configured, url, username, filename, hasPassword }, lastBackupAt, lastRestoreAt, lastBackupResult }`；`PATCH /api/backup` `{ webdav: { url?, username?, password?, filename? } }`；`url` 留空保存即清除 WebDAV 配置（包括已保存密码）
- 快照：`GET /api/backup/export`（`Content-Disposition: attachment`）、`POST /api/backup/import` `{ snapshot }` 或直接传快照 → `{ ok: true, restored: { providers, gatewayKeys, mcpServers, knowledgeBases, memoryRecords, tasks, prompts, skills, aliases, channels, miniApps }, backup }`
- 导入校验：`format` 必须为 `cherry-studio-web-backup` 且 `version` 为 1，否则 400 `invalid_backup`；数组字段逐项过滤非法条目；路由重试次数限制在 0-5，回退模型最多 10 个；导入后立即 `persist()` 并重启 Telegram 轮询
- WebDAV：`POST /api/backup/webdav/upload` → `{ ok, status?, message, at? }`；`POST /api/backup/webdav/download` → `{ ok, status?, message, restored? }`（失败时通过 `ok: false` / HTTP 200 返回可读原因，未配置地址时 400 `webdav_not_configured`）
- 界面：「备份与同步」页；导出 / 导入与 WebDAV 操作均需在界面中手动触发，不会自动定时同步

---

## 多模态与 Rerank 接口

以下接口均使用网关密钥鉴权（`Authorization: Bearer csw-...` 或 `x-api-key`），请求写入 `/v1` 网关日志；需先在「模型服务」中添加并启用对应模型。目前仅支持 OpenAI 兼容协议的供应商，Anthropic / Gemini 协议会返回 400 与可读错误。

| 接口 | 请求要点 | 返回 |
| --- | --- | --- |
| `POST /v1/images/generations` | `{ model, prompt（必填）, n?（1-10，默认 1）, size?, quality?, response_format?, ... }`，其余字段原样传给上游 `{base}/images/generations` | 上游 JSON（通常为 `{ created, data: [{ url | b64_json }] }`） |
| `POST /v1/audio/speech` | `{ model, input（必填，≤ 4096 字符）, voice（必填）, response_format?, speed? }` → `{base}/audio/speech` | 音频字节，Content-Type 取上游（默认 `audio/mpeg`） |
| `POST /v1/audio/transcriptions` | `multipart/form-data`：`file`（必填）、`model`（必填），可选 `language`、`prompt`、`response_format`、`temperature`；网关重建表单后转发到 `{base}/audio/transcriptions` | 上游响应原文与 Content-Type（通常为 `{ text }`） |
| `POST /v1/rerank` | `{ model, query（必填）, documents（非空数组，字符串或 `{ text }`，≤ 256 条）, top_n? }` → `{base}/rerank` | 归一化 `{ id, object: "list", model, results: [{ index, relevance_score, document }] }`（按分数降序，上游有 `usage` 时附带） |
| `POST /v1/documents/extract` | `{ filename?, content?, content_base64?, ocr?, ocrLang? }`（`content` 与 `content_base64` 二选一） | 见下方「文档文本提取与 OCR」 |

```powershell
# 图像生成
curl http://127.0.0.1:8787/v1/images/generations -H "Authorization: Bearer csw-..." -H "Content-Type: application/json" `
  -d '{"model":"gpt-image-1","prompt":"a cherry robot on a desk","n":1}'

# Rerank
curl http://127.0.0.1:8787/v1/rerank -H "Authorization: Bearer csw-..." -H "Content-Type: application/json" `
  -d '{"model":"rerank-mock","query":"哪个水果是红色的","documents":[{"text":"苹果是红色的水果"},{"text":"天空是蓝色的"}],"top_n":2}'

# 语音转写（multipart）
curl http://127.0.0.1:8787/v1/audio/transcriptions -H "Authorization: Bearer csw-..." `
  -F "model=whisper-1" -F "language=zh" -F "file=@voice.wav"
```

---

## 文档文本提取与 OCR

`POST /v1/documents/extract`（网关密钥）与 `POST /api/documents/extract`（管理员令牌）提供同一能力：

- 支持格式：
  - `.docx`（段落、制表符、换行、XML 实体）、`.xlsx`（共享字符串、数值、布尔、内联字符串、跨列对齐；输出 `## 工作表名` + TSV 行）、`.pptx`（按幻灯片序号提取并合并段落）、`.html` / `.htm`（标题 + 可读正文，优先 `<article>` / `<main>`）、`.txt` / `.md` / `.json` / `.csv` / `.tsv` / `.log` / `.yml` / `.yaml` / `.xml` 与无扩展名文本
  - `.pdf`：优先用 `pdfjs-dist` 提取文本层（最多扫描 400 页）；若没有文本层（扫描件）或请求显式指定 `ocr: true`，则用 `@napi-rs/canvas` 将最多前 6 页栅格化为图片，再用 `tesseract.js` OCR
  - `.png` / `.jpg` / `.jpeg` / `.webp` / `.bmp`（或没有扩展名但文件头是图片）：直接通过 `tesseract.js` OCR
- OCR 语言：内置离线语言数据（`@tesseract.js-data/eng` 与 `@tesseract.js-data/chi_sim`），首次使用时复制到系统临时目录的 `csw-ocr-tessdata` 缓存目录，不访问外网；请求可用 `ocrLang`（或 `ocr_lang`）指定 `eng`、`chi_sim` 或 `eng+chi_sim`，未指定时取 `CHERRY_WEB_OCR_LANGS`（默认 `eng+chi_sim`）；最多 3 种语言，其他语言返回 400 `unsupported_ocr_language`。中文 OCR 结果中相邻汉字 / 中文标点之间的多余空格会自动合并
- 请求：`{ "filename": "report.pdf", "content_base64": "...", "ocrLang": "eng+chi_sim" }`（支持 `data:...;base64,` 前缀）或 `{ "filename": "note.md", "content": "..." }`；PDF / 图片可传 `"ocr": true` 强制对文本层 PDF 也执行 OCR；原始文件上限 8 MB，解压后总量上限 24 MB，返回文本最多 500,000 字符
- 返回：`{ filename?, format: "docx" | "xlsx" | "pptx" | "pdf" | "image" | "html" | "text", title?, chars, text, truncated?, ocr?, pageCount? }`；`ocr: true` 表示文本由 OCR 生成或补充，`pageCount` 为 PDF 总页数
- 在「知识库」页点击「读取文档 / 图片」选择上述文档、PDF 或图片时会自动调用该接口提取 / OCR 正文再入库（单篇入库上限 120,000 字符）
- 常见错误：损坏或加密的 PDF 返回 400 `invalid_document`；OCR 结果为空返回 400 `empty_document`；OCR 引擎 / 语言数据异常返回 500 `ocr_unavailable` / `ocr_failed`（`/v1` 网关错误体为 OpenAI 错误结构，`/api` 为 `{ error, message }`）
- 限制：OCR 识别准确率受图片清晰度、排版、字体与语言影响，不保留表格结构 / 公式 / 版式；PDF OCR 仅处理前 6 页（文本层最多 400 页），图片 OCR 不做版面分析；不支持旧版 `.doc` / `.xls` / `.ppt`、加密压缩包或需要解压密码的文档

---

## 提示词库（MCP Prompts）

在「提示词库」页创建模板并启用后，Agent 连接 `/mcp` 即可把模板当原生 MCP Prompt 使用：

```json
{"jsonrpc":"2.0","id":1,"method":"prompts/list"}
{"jsonrpc":"2.0","id":2,"method":"prompts/get","params":{"name":"promptlib__weekly_report","arguments":{"audience":"产品团队","period":"第 48 周"}}}
```

- 模板名称为 `promptlib__<slug>`，slug 规则与 MCP 工具前缀一致（ASCII 化、小写、最长 28 字符；纯中文名称回退为 `p_<ID 后 4 位>`；重名加 `_2`）；描述为 `[提示词库] <描述或名称>`
- 正文中的 `{{变量}}` 自动成为 `arguments`（`required: false`）；`prompts/get` 返回一条 `role: "user"` 的文本消息，传入的变量被替换，未传的变量保留原占位符
- 停用提示词库或删除对应模板后，不再出现在 `prompts/list`，`prompts/get` 返回 JSON-RPC 错误；调用成功会写入聚合网关日志（`serverId: builtin:promptlib`，来源「提示词库」）
- 管理 API：`GET /api/prompts`、`PATCH /api/prompts`（`enabled`）、`POST /api/prompts`（`{ name, description?, content, tags? }`）、`PATCH|DELETE /api/prompts/:id`
- 当前限制：模板正文、标签以明文保存在 `data/db.json`；模板数量上限 200 条，单条正文 ≤ 20,000 字符；不支持在模板内递归引用其他模板

---

## 定时任务与 Webhook

「定时任务」页用于创建常驻 cron 任务；任务由后端调度器每 `TASK_TICK_MS`（默认 10 秒）检查一次，到期后依次执行并立即推进 `nextRunAt`，服务离线期间错过的触发不会补跑。调度器运行在单个后端进程内，仅支持单实例部署。

### 1. 任务字段与模板

| 字段 | 说明 |
| --- | --- |
| `name` | 任务名称（唯一，≤ 80 字符） |
| `schedule` | 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周）cron，如 `0 9 * * 1-5`、`*/5 * * * *`；支持 `*`、范围 `a-b`、列表、步长 `*/n` / `a-b/n`，周字段 `0` 与 `7` 都表示周日 |
| `model` | 网关模型 ID 或 `providerId:modelId`（创建 / 修改时校验模型可用） |
| `systemPrompt` / `userPrompt` | 系统与用户提示词；用户提示词必填；模板变量 `{{date}}`（YYYY-MM-DD）、`{{time}}`（HH:mm:ss）、`{{datetime}}`、`{{taskName}}` |
| `maxTokens` | 1-8192，默认 1024 |
| `enabled` | 是否参与定时与入站 Webhook 触发；停用后仍可手动「立即运行」 |
| `webhookUrl` | 可选，出站 Webhook 地址（http/https） |
| `webhookFormat` | 出站 Webhook 载荷格式：`json`（默认，通用 `task.completed` 事件）或 `dingtalk` / `wecom` / `feishu`（IM 群机器人文本消息结构） |
| `webhookEnabled` / `hookToken` | 入站 Webhook 开关与令牌（创建时生成 `whk_...`，修改任务不会改变令牌） |

### 2. 执行与 API

- 管理 API：`GET /api/tasks`（`{ tasks, logs, tickMs, now }`）、`POST /api/tasks`、`PATCH /api/tasks/:id`、`DELETE /api/tasks/:id`、`POST /api/tasks/:id/run`（立即运行，返回 `{ run, state }`）、`DELETE /api/tasks/logs`
- 修改 `schedule` 或从停用切到启用时会以当前时间重算 `nextRunAt`；停用任务 `nextRunAt = null`
- 同一任务同一时刻只允许一个运行实例；到期时若上一次仍在运行则跳过本次
- 模型调用超时 120 秒；任务调用模型失败也会写入运行日志，并照常尝试投递出站 Webhook

### 3. 入站 Webhook

```powershell
curl -X POST http://127.0.0.1:8787/hooks/whk_你的任务令牌 `
  -H "Content-Type: application/json" `
  -d '{"prompt":"请总结今天与 Cherry Studio 相关的消息"}'
```

- 令牌即凭证：无需管理员令牌或网关密钥；无效令牌返回 404 `invalid_hook`，任务停用或未开启入站触发返回 403 `hook_disabled`；任务正在运行时返回 409 `task_running`
- 请求体可选 `prompt` 字段，非空时覆盖本次的用户提示词（仍会渲染模板变量，上限 8000 字符）

### 4. 出站 Webhook 载荷

```json
{
  "event": "task.completed",
  "taskId": "task_...",
  "taskName": "每日行业早报",
  "runId": "run_...",
  "trigger": "schedule",
  "startedAt": "2026-12-26T01:00:00.000Z",
  "status": "success",
  "model": "providerId:modelId",
  "output": "模型输出文本",
  "error": null,
  "usage": { "promptTokens": 21, "completionTokens": 46 }
}
```

- `trigger` 为 `schedule` / `manual` / `webhook`；失败时 `status: "error"` 且 `error` 为可读错误信息
- `webhookFormat` 为 `dingtalk` / `wecom` 时发送 `{ "msgtype": "text", "text": { "content": "[任务名] 结果或错误摘要" } }`；为 `feishu` 时发送 `{ "msg_type": "text", "content": { "text": "..." } }`；文本内容截断到约 1,800 字符，可直接粘贴钉钉 / 企业微信 / 飞书群机器人的 Webhook 地址
- 投递超时 10 秒；非 2xx 响应会在运行日志的 `delivery` 中记录 `ok: false`、状态码与错误摘要
- 当前限制：任务动作仅支持「调用模型生成内容」，不支持在任务内直接调用 MCP 工具；不支持为单个任务配置时区；不支持失败重试投递；秒级（6 位）cron 仅建议调试时使用（默认调度间隔 10 秒）

---

## 知识库与 Embeddings

### 1. 网关 Embeddings 接口

`POST /v1/embeddings` 兼容 OpenAI Embeddings API：使用网关密钥鉴权，`model` 填写已启用的 Embedding 模型 ID 或 `providerId:modelId`。

```powershell
curl http://127.0.0.1:8787/v1/embeddings `
  -H "Authorization: Bearer csw-你的网关密钥" `
  -H "Content-Type: application/json" `
  -d '{"model":"text-embedding-3-small","input":["第一段文本","第二段文本"]}'
```

- `input` 支持单个字符串或字符串数组（上限 2048 条，空字符串会被拒绝）；返回 `{ object: "list", data: [{ object: "embedding", index, embedding }], model, usage: { prompt_tokens, total_tokens } }`
- 上游适配：OpenAI 兼容供应商调用 `{base}/embeddings`；Gemini 调用 `models/{model}:batchEmbedContents`；Anthropic 协议没有 Embeddings，会返回 400 与可读提示
- 请求写入 `/v1` 网关日志（`api=openai`、预览 `Embeddings × N`、token 用量）并计入密钥调用次数

### 2. 知识库

在「知识库」页：

- 所有知识库共用一个 Embedding 模型：只列出可实际生成向量的模型（已对外显示、OpenAI 兼容或 Gemini 协议、识别为向量嵌入用途的模型；自动选择首个可用模型，也可手动选择）；「记忆」页提供同一份筛选列表与选择器；只有切片总数为 0 时允许更换，之后需先删除全部文档
- 新建知识库（名称唯一）→ 选中知识库 → 粘贴正文或点击「读取文档 / 图片」载入文档（≤ 8 MB：`.docx` / `.xlsx` / `.pptx` / `.html` 提取正文，`.pdf` 提取文本层或自动 OCR，`.png` / `.jpg` / `.webp` / `.bmp` OCR，文本类文件直接读取）→ 点击「添加到知识库」
- 入库流程：规范化换行 → 按段落 / 句子边界滑动切分（默认每片 800 字符、重叠 150 字符）→ 每批 32 片调用 Embedding 模型 → 切片与向量写入 `data/db.json`；单篇上限 120,000 字符；上游失败不会落库
- 管理 API：`GET /api/knowledge`、`PATCH /api/knowledge`（`enabled`、`embeddingModel`）、`POST /api/knowledge/bases`、`PATCH|DELETE /api/knowledge/bases/:id`、`POST /api/knowledge/bases/:id/documents`、`DELETE /api/knowledge/documents/:id`、`POST /api/knowledge/search`（`{ query, baseId?, topK? }`）
- 「检索测试」：对问题向量化后与切片向量求余弦相似度，返回最相关的 Top K 片段（含知识库名、文档标题、切片序号、相似度分数与正文），与 Agent 调用 `knowledge_search` 的结果一致
- 启用「知识库服务」且至少有一个知识库时，聚合网关自动暴露 `knowledge_list` 与 `knowledge_search`；停用知识库服务或删除全部知识库后不再暴露

### 3. Agent 通过 MCP 使用知识库

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"knowledge_search","arguments":{"query":"如何配置聚合网关","top_k":5}}}
```

- `knowledge_list`：无参数，返回 `structuredContent.bases: [{ id, name, description, documentCount, chunkCount }]` 与当前 Embedding 模型
- `knowledge_search`：入参 `query`（必填）、`base_id`（可选，仅检索该知识库）、`top_k`（1-10，默认 5）；返回文本列表与 `structuredContent.results: [{ baseId, baseName, documentId, title, chunkIndex, score, text }]`；未配置 Embedding 模型或向量维度不一致时返回带指引的 `isError`
- 知识库工具对所有具备 MCP 访问权限的网关密钥生效；调用写入聚合网关日志（`serverId: builtin:knowledge`，来源「内置知识库」）

当前限制：文档正文、切片与向量以明文存放在本机 `data/db.json`，请勿放入不希望落盘的敏感内容；入库前仅做文本提取（PDF / 图片 OCR），单篇上限 120,000 字符，OCR 结果可能含识别错误；未接入外部 Rerank 模型，只按向量余弦相似度排序。

---

## 长期记忆服务（memory_*）

「记忆」页用于管理跨 Agent 的长期记忆，也可以只让 Agent 通过 MCP 工具自行读写：

| 工具 | 说明 | 入参 | 返回 |
| --- | --- | --- | --- |
| `memory_add` | 添加记忆；传入 `id` 时原地更新（重算向量） | `content`（必填，≤ 4000 字符）、`namespace`（默认 `default`）、`tags`（≤ 10 个）、`id`（可选，更新已有记忆） | 文本确认 + `structuredContent.record`（不含向量） |
| `memory_search` | 语义检索记忆 | `query`（必填）、`namespace`（可选，省略则检索全部命名空间）、`top_k`（1-10，默认 5） | 文本列表 + `structuredContent.results: [{ id, namespace, content, tags, score, createdAt, updatedAt }]` |
| `memory_list` | 按更新时间倒序列出记忆 | `namespace`（可选）、`limit`（1-50，默认 20） | 文本列表 + `structuredContent: { namespace?, total, memories }` |
| `memory_delete` | 按 ID 删除记忆 | `id`（必填） | 文本确认 + `structuredContent: { deleted, id, remaining }` |

- 命名空间：`namespace` 最长 60 字符，默认 `default`；`memory_search` / `memory_list` 省略 `namespace` 时覆盖全部命名空间，传入时只作用于该命名空间
- Embedding 模型：与知识库共用（在「知识库」页配置），未配置或不可用时 `memory_add` / `memory_search` 返回带指引的 `isError`
- 管理 API：`GET /api/memory`、`PATCH /api/memory`（`enabled`）、`POST /api/memory/records`（`{ content, namespace?, tags? }`）、`DELETE /api/memory/records/:id`、`DELETE /api/memory/namespaces/:namespace`、`POST /api/memory/search`（`{ query, namespace?, topK? }`）
- 界面：启停开关、Embedding 状态与统计、手动添加记忆、按命名空间筛选 / 删除 / 清空命名空间、检索测试
- 停用记忆服务后聚合网关不再暴露 `memory_*` 工具；调用写入聚合网关日志（`serverId: builtin:memory`，来源「内置记忆」）并计入密钥的 MCP 调用次数

记忆检索示例：

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"用户喜欢喝什么茶","namespace":"claude-code","top_k":3}}}
```

当前限制：记忆正文、命名空间、标签与向量以明文保存在 `data/db.json`，单条 ≤ 4,000 字符，总量上限 2,000 条；向量检索只按余弦相似度排序，不维护记忆之间的图关系（不同于 Cherry Studio 桌面端内置的 Knowledge Graph Memory MCP）。

---

## 内置联网工具（web_search / web_fetch）

「MCP 服务器」页的 **内置联网工具** 卡片用于配置聚合网关自带的两个无前缀工具，本地 Agent 不需要再单独安装搜索 / 抓取类 MCP 服务器：

| 工具 | 说明 | 入参 | 返回 |
| --- | --- | --- | --- |
| `web_search` | 网页搜索，需要配置搜索服务：Tavily、Tavily Proxy（MCP）、Exa、博查 Bocha、Brave Search 或自建 SearXNG（无需 Key）。Base URL 可留空使用官方 / 默认地址，也可覆盖为代理 / 兼容服务地址 | `query`（必填）、`max_results`（1-10，默认 5） | 文本编号列表（标题 / 链接 / 摘要）+ `structuredContent: { query, provider, results: [{ title, url, snippet }] }` |
| `web_fetch` | 抓取 http/https 网页并提取标题与可读正文，**无需配置即可使用** | `url`（必填）、`max_chars`（500-30000，默认 8000） | 文本（标题、最终 URL、正文）+ `structuredContent: { url, finalUrl, title, mimeType, content, truncated }` |

要点：

- 两个工具由聚合网关对所有具备 MCP 访问权限（`mcpAccess` 非 `none`）的网关密钥暴露；启停开关在卡片右上角，停用后 `tools/list` 不再返回它们，调用会得到「未找到工具」
- 未配置搜索服务时 `web_search` 仍会出现在工具列表中，调用会返回带配置指引的 `isError` 结果；`web_fetch` 始终可用
- `web_fetch` 行为：手动跟踪最多 5 次重定向（每一跳都重新做 SSRF 校验）；超时 20 秒、响应体上限 2 MB；拒绝图片 / 音频 / 视频 / PDF / 压缩包等非文本内容类型；HTML 优先提取 `<article>` / `<main>` 正文（内容足够长时），去除脚本、样式、注释与标签并解码常见 HTML 实体；按 `Content-Type` 的 charset 解码（支持 GBK 等）；正文超过 `max_chars` 时截断并标记 `truncated`
- `web_fetch` SSRF 防护：默认拒绝 `localhost`、`*.local`、`*.internal`、回环 / 私有 / 链路本地 / CGNAT / 组播等 IPv4 与 IPv6 地址，并解析域名检查所有 A/AAAA 记录，拒绝任何解析到内网地址的域名
- 搜索服务配置通过管理 API 读写：`GET /api/web-tools`、`PATCH /api/web-tools`（`{ enabled?, search?: { provider?, apiKey?, baseUrl? } }`）、`POST /api/web-tools/test`（可只传草稿 `search` 字段做未保存测试，也可传 `query` 指定测试关键词）；`apiKey` 与其他凭据一样 AES-256-GCM 加密写入 `db.json`
- Tavily Proxy（MCP）：`provider = "tavily-proxy"`，默认 MCP 地址 `https://tavily.xlan.xyz/mcp`（留空 baseUrl 时使用；baseUrl 仅有域名 / 根路径时自动补 `/mcp`），API Key 填写 Bearer 令牌；调用流程为 `initialize`（记录 `Mcp-Session-Id`）→ `notifications/initialized` → `tools/call tavily-search`（`query`、`max_results`、`search_depth: "basic"`、`include_answer: false`）→ 尽力 `DELETE` 关闭会话；同时支持 `text/event-stream` SSE 与普通 JSON 响应，优先读取 `structuredContent`，回退解析 `content[0].text` JSON；HTTP 401/403/429、JSON-RPC error、工具 `isError` 均返回可读错误。`web_fetch` 仍使用本地 SSRF 防护抓取，不经过该 MCP。Docker 部署且 MCP 服务与网关在同一台主机时，容器常无法通过公网域名回环访问反向代理（会得到 `ECONNRESET`），`docker-compose.yml` 已默认将 `tavily.xlan.xyz` 映射到 `host-gateway` 走宿主机网关；自建时若域名不同，请把对应域名加入主 `docker-compose.yml` 的 `extra_hosts`（不要只写在 `docker-compose.override.yml`：部分面板或显式 `-f docker-compose.yml` 重建不会加载 override）
- 调用会写入聚合网关日志（`serverId: builtin:web`，来源显示为「内置联网工具」），并计入该密钥的 MCP 调用次数；停用内置工具后统计中的「可调用工具」会同步减少

---

## 使用 MCP 聚合网关

在「MCP 服务器」页顶部卡片可以看到端点 `http://127.0.0.1:8787/mcp`、各服务器前缀、密钥权限与接入示例。密钥与 `/v1` 共用，默认（`mcpAccess = all`）可访问全部已启用的 MCP 服务器。

```powershell
# Claude Code
claude mcp add --transport http cherry-web http://127.0.0.1:8787/mcp `
  --header "Authorization: Bearer csw-你的网关密钥"

# 通用 mcpServers JSON（Claude Desktop / Cursor / Cherry Studio 等）
# {
#   "mcpServers": {
#     "cherry-web": {
#       "type": "http",
#       "url": "http://127.0.0.1:8787/mcp",
#       "headers": { "Authorization": "Bearer csw-你的网关密钥" }
#     }
#   }
# }
```

也可以直接用 cURL 验证（网关为无状态模式，返回 JSON 而非 SSE 流）：

```powershell
curl http://127.0.0.1:8787/mcp `
  -H "Authorization: Bearer csw-你的网关密钥" `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

要点：

- 工具 / Prompt 形如 `<前缀>__<原名>`（如 `demo__echo`、`demo__code_review`），前缀见卡片中的「服务器与工具前缀」；资源的完整 `cherry-mcp://...` 地址请从 `resources/list` 获取并原样传给 `resources/read`
- 调用工具返回上游的 `content`（文本、图片、音频等）、`isError` 与 `structuredContent`；上游失败或工具不存在时返回 `isError: true` 的工具结果，未知资源 / Prompt 返回 JSON-RPC 错误
- 在卡片中把密钥的「MCP 访问」改为 **指定服务器** 或 **禁止访问** 可收紧权限；权限修改立即生效，`none` 只影响 `/mcp`，不影响该密钥调用 `/v1`
- 停用的 MCP 服务器或停用的密钥不会暴露给网关；已停用网关时 `/mcp` 返回 503

---

## Docker 部署

项目自带多阶段 `Dockerfile`、`docker-compose.yml` 与 `.env.example`，使用 `node:22-bookworm-slim`（Debian 12 slim，glibc）作为构建与运行基础镜像，原生依赖 `@napi-rs/canvas` 直接使用 `linux-x64-gnu` 预编译包，适合 PDF 栅格化与 OCR。

```powershell
# 1. 准备环境变量（.env 已在 .gitignore 中，不会被提交）
Copy-Item .env.example .env
# 编辑 .env：至少设置 CSW_BIND、CSW_PORT；对外开放时务必设置 CHERRY_WEB_ADMIN_TOKEN

# 2. 构建并启动
docker compose up -d --build

# 3. 查看状态与日志
docker compose ps
docker compose logs -f --tail 100

# 4. 停止 / 更新
docker compose down
docker compose up -d --build
```

要点：

- 镜像构建分阶段：`deps`（完整依赖）→ `build`（`pnpm build` 构建前端 + `node scripts/build-server.mjs` 用 esbuild 把服务端预编译为单文件 `dist-server/index.js`，第三方依赖保持 external）→ `prod-deps`（`pnpm prune --prod`）→ 运行镜像（只保留生产依赖、`dist/`、`dist-server/`、`server/`（演示 MCP 脚本等）、`shared/`、`package.json`、`tsconfig.json`）；容器以 `node dist-server/index.js` 启动，不再通过 `tsx` 运行 TypeScript，省去 tsx CLI 与 esbuild 常驻进程（空闲内存约 120MB → 70MB 左右）；本地可用 `pnpm build:server` 生成 `dist-server/index.js`
- Dockerfile 不使用外部 `# syntax=...` 前端镜像，兼容只代理 Docker Hub 镜像的 registry mirror；构建阶段默认以 `NODE_OPTIONS=--max-old-space-size=1024` 限制 Node 堆，可用 compose 构建参数 `APT_MIRROR=mirrors.aliyun.com`（默认 `deb.debian.org`）替换运行阶段 apt 源；内存较小的主机建议配置 swap（如 4GB）后再构建
- 运行镜像以非 root 的 `node` 用户（uid 1000）运行；数据目录绑定为 `./data:/data`，请确保宿主机 `./data` 对 uid 1000 可写（Linux 上可执行 `chown -R 1000:1000 ./data`；Windows Docker Desktop 通常无需处理）
- 容器内固定 `NODE_ENV=production`、`HOST=0.0.0.0`、`PORT=8787`、`CHERRY_WEB_DATA_DIR=/data`；Compose 将端口发布到 `${CSW_BIND}:${CSW_PORT}`，默认 `127.0.0.1:8787`（仅本机），对外开放可设 `CSW_BIND=0.0.0.0`
- 远程部署时设置 `CHERRY_WEB_PUBLIC_URL=http://你的域名:端口`，让 Cherry Cloud OAuth 回调跳转回可访问的前端地址
- 放在 HTTPS 反向代理后时，代理转发到容器应保留 `Host` 为公网域名并设置 `X-Forwarded-Proto https`（如 Nginx / OpenResty：`proxy_set_header Host $host; proxy_set_header X-Forwarded-Proto $scheme;`）；容器地址属于私有网络，默认被视为受信代理，API 网关的 Base URL 会自动显示为 `https://<域名>/v1`。若代理不在私有 / 回环地址，请通过 `CHERRY_WEB_TRUSTED_PROXIES` 指定其地址
- `docker-compose.yml` 使用 `network_mode: bridge`（默认网桥，网关为 `172.17.0.1`），并添加 `host.docker.internal:host-gateway` 与 `tavily.xlan.xyz:host-gateway`，方便容器访问宿主机上的服务（如本地 WebDAV / 代理）及同机反向代理后的 Tavily Proxy MCP；Linux 上由 Docker 自动映射到宿主机网关，部署后可用 `docker exec cherry-studio-web getent hosts tavily.xlan.xyz` 确认解析到宿主机网关地址
- MCP 的 `stdio` 模板在容器内只能直接运行镜像里已有的命令（`node` / `npx`）；依赖 `uvx` / Python 的服务器需要自行扩展镜像或改用远程 HTTP / SSE MCP
- 停止并删除容器（保留 `./data`）：`docker compose down`；连同数据一起清理需手动删除 `./data` 或使用命名卷并 `docker compose down -v`
- 更新部署推荐使用 `bash scripts/deploy.sh`：构建前记录当前容器使用的镜像 ID，执行 `docker compose build` 与 `docker compose up -d --force-recreate`（即使镜像 ID 未变也会重建容器，确保 compose / `extra_hosts` 等配置变更生效），等待新容器健康检查通过（默认最长 90 秒，可用 `CSW_HEALTH_TIMEOUT` 调整）后再删除旧镜像 ID；只清理本项目上一个镜像，不影响宿主机上的其它容器与镜像；若新容器不健康则保留旧镜像并退出，便于回滚

---

## 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 后端与生产模式 Web 端口 |
| `HOST` | `127.0.0.1` | 监听地址。仅本机使用请保持默认；设为 `0.0.0.0` 前请阅读下方安全说明 |
| `CHERRY_WEB_ADMIN_TOKEN` | 未设置 | 设置后启用管理 API 鉴权：除 `/api/health`、`/api/auth/*` 外的所有 `/api/*` 请求必须携带 `Authorization: Bearer <令牌>` 或 `x-admin-token`，界面会显示登录页；未设置时管理接口不鉴权（仅建议监听 `127.0.0.1` 时使用） |
| `CHERRY_WEB_DATA_DIR` | `./data`（相对启动目录） | 数据目录，存放 `db.json` 与 `.secret.key` |
| `CHERRY_WEB_SECRET` | 未设置 | 设置后由它派生 AES-256-GCM 密钥，不再读写 `data/.secret.key`；修改后旧密文将无法解密 |
| `CHERRY_CLOUD_REGION` | 自动解析 | Cherry Plus 登录区域：`cn`（`cloud.cherryai.com.cn`）或 `global`（`cloud.cherryai.com`）。未设置时调用 `config.cherry-ai.com/v1/resolve` 并按本机时区推断 |
| `CHERRY_CLOUD_CLIENT_VERSION` | `2.2.8` | 登录授权请求中声明的 Cherry Studio 客户端版本，用于兼容 Cherry Cloud 服务端版本校验；如官方要求更高版本可调整 |
| `CHERRY_WEB_PUBLIC_URL` | 未设置 | 可选：Cherry Cloud OAuth 完成后浏览器跳转回的前端公开地址（`http://` 或 `https://`，取其 origin）；未设置时使用登录请求的 `Origin`，否则回退 `http://127.0.0.1:<PORT>` |
| `CHERRY_WEB_TRUSTED_PROXIES` | 未设置（信任回环与私有 / 链路本地地址） | 可选：受信任反向代理地址，逗号分隔的 IP 或 IPv4 CIDR，`*` / `all` 表示信任全部，`none` 表示不信任任何代理。仅当请求的直接来源命中时，API 网关 Base URL 与 MCP 聚合网关地址才采用 `X-Forwarded-Proto`（`http` / `https`）、`X-Forwarded-Host`、`X-Forwarded-Port` |
| `CHERRY_CLOUD_MACHINE_ID` | 未设置 | 可选：指定机器 ID（32 位十六进制或 UUID）用于生成 Cherry Cloud 机器码；未设置时读取系统机器 ID（Windows MachineGuid / Linux machine-id / macOS IOPlatformUUID），都取不到时首次登录生成随机 ID 并随凭据保存 |
| `CHERRY_CLOUD_API_ORIGIN` | 未设置 | **仅开发 / 冒烟测试**：覆盖 Cherry Cloud API origin（例如本地 mock 服务）；生产环境请勿设置，否则登录与模型请求会发往该地址 |
| `MODEL_GROUP_MIN_HEALTH_INTERVAL_MS` | `5000` | 模型路由组主动健康检查允许的最小间隔（毫秒，默认 5000，最小 100）；仅调试 / 冒烟测试时建议调小，生产保持默认以减少探测请求与 Token 消耗 |
| `BACKEND_URL` | `http://127.0.0.1:8787` | 仅开发模式：Vite 代理目标 |
| `MCP_GATEWAY_WAIT_MS` | `20000` | MCP 聚合网关处理列表请求时，等待已启用但尚未连接完成的服务器的最长时间（毫秒） |
| `WEB_TOOLS_ALLOW_PRIVATE` | 未设置 | 设为 `1` 时允许 `web_fetch` 抓取本机 / 内网地址。**仅供本地开发或冒烟测试使用，切勿在开放环境中启用**（会关闭 SSRF 防护） |
| `TASK_TICK_MS` | `10000` | 定时任务调度器的检查间隔（毫秒，最小 50）。秒级 cron 调试 / 冒烟测试时可调小；默认 10 秒足以覆盖分钟级 cron |
| `CHANNEL_POLL_MS` | `2000` | IM 频道中 Telegram Bot 长轮询的间隔（毫秒，最小 50）；仅调试 / 冒烟测试时建议调小 |
| `CHERRY_WEB_OCR_LANGS` | `eng+chi_sim` | 文档 / 图片 OCR 的默认语言（可选 `eng`、`chi_sim` 或 `eng+chi_sim`，用 `+` 连接；内置语言数据包随依赖安装）。单次请求可用 `ocrLang` 覆盖 |
| `SMOKE_BASE` | 未设置 | 未设置时冒烟脚本自启隔离实例；设置后测试该地址上的运行实例 |
| `NODE_ENV` | 未设置 | `pnpm start` 自动设为 `production`，启用 `dist/` 静态托管 |

示例：

```powershell
$env:PORT = "9000"
$env:CHERRY_WEB_DATA_DIR = "D:\cherry-web-data"
pnpm start
```

---

## 测试

```powershell
pnpm typecheck   # TypeScript 类型检查
pnpm smoke       # 端到端冒烟测试
```

`pnpm smoke` 默认会在随机端口启动一个使用临时数据目录的独立后端，配合内置的 OpenAI / Anthropic / Gemini / Telegram / WebDAV / Cherry Cloud mock 服务完成 561 项检查（管理鉴权、供应商、模型拉取、连接测试、单模型连接测速 `POST /api/providers/:id/models/test`（覆盖 OpenAI / Anthropic / Gemini / Cherry Plus、草稿凭据校验以及关闭「对外显示」的模型仍可测速）、反向代理 origin 识别（默认使用请求地址；受信代理的 X-Forwarded-Proto / X-Forwarded-Host / X-Forwarded-Port 生效、逗号列表取首值、默认端口不追加、只有 Proto 时保留 Host、非法值回退；API 网关与 MCP 聚合网关地址一致）、模型元数据（预置目录映射 / 上游 /models 解析（上下文、最大输出、输入输出能力、功能标签）/ Gemini 思考标记 / 手动添加保留元数据 / PATCH 编辑与手动字段标记 / 非法值拒绝 / 恢复自动值 / `sync-auto` 同步全部：目录值恢复、未知模型清空元数据并还原名称、对外显示状态不变）、未传 max_tokens 时自动填入模型最大输出（OpenAI 兼容、Anthropic、Gemini、Cherry Plus、Responses、Playground、模型路由组、重试与回退按命中成员分别取值；客户端传入时原样使用；无元数据时 OpenAI 不补、Anthropic / Responses 回退 4096）、`GET /v1/models` 返回模型参数（OpenAI 与 Anthropic 格式的对外显示单模型带出模型服务设定、空字段不返回；模型路由组取当前可用成员参数、首选成员停用后改用下一可用成员、无可用成员时仅基础字段；管理端 `/api/gateway` 组条目一致）、模型「对外显示」开关与名称空间（开关切换实时控制 `/v1/models` 与 `/api/gateway` / 关闭「对外显示」的模型直调返回 404 且 `providerId:modelId` 无法绕过，但仍可作为模型路由组成员调度与测速 / 开启「对外显示」的模型支持普通 ID 与 `providerId:modelId` 调用 / 模型路由组与对外显示单模型同名时启用组优先并覆盖单模型，停用或删除后单模型恢复 / 列表只列普通名称且不含 `group:` / 旧 `group:<组名>` 静默兼容 / 别名与对外显示模型、模型路由组互斥并支持中文与单个空格 / 备份导入迁移旧 `group:` 配置）、网关密钥、流式与非流式对话、缓存命中 / 缓存写入 / 推理 Token 与流式延迟（ttftMs / thinkMs）解析、用量统计（`/api/usage` 累计与 `days` 窗口 / 上一周期 offset / 服务商与模型筛选 / 累计模式筛选不重复计数 / median·mean 口径 / 性能聚合与按模型拆分 / 构成与分布字段 / 总览用量概览）、Anthropic Messages 兼容接口的鉴权 / 流式事件 / 工具调用 / count_tokens / 日志、MCP 模板 / 工具 / 资源 / Prompt / 导入、MCP 聚合网关的鉴权 / 自动连接 / 命名空间 / 调用 / 按服务器授权 / 日志统计、内置联网工具的配置校验 / 测试搜索 / web_search 与 web_fetch 调用 / 重定向 / 二进制与协议拒绝 / 启停 / Tavily Proxy MCP（自动补 `/mcp`、Bearer 前缀处理、SSE 初始化与 tavily-search 调用、会话 DELETE、鉴权与工具 isError 错误透传），/v1/embeddings 与知识库全流程，长期记忆的跨命名空间 / 限定命名空间检索、原地更新、列表、删除、管理端添加与检索、启停后工具暴露变化、日志与命名空间清空，定时任务的字段校验 / cron 解析与 nextRunAt 重算 / 手动执行与模板渲染 / 出站 Webhook 成功与失败投递 / 入站 Webhook 触发与令牌校验 / 后台调度器自动执行 / 日志清空与删除，以及图像生成、语音合成、multipart 语音转写、Rerank 归一化与排序、DOCX / XLSX / PPTX / HTML 文档提取、PDF 文本层与损坏 PDF 拒绝、图片 OCR（英文与多语言）与扫描版 PDF 自动 OCR、提示词库 CRUD 与变量渲染 / MCP Prompts 暴露 / 启停 / 删除、出站 Webhook 的 dingtalk / feishu / json 格式、Responses API 非流式 / 流式 / 工具调用 / 日志、Skills 仓库 CRUD 与 MCP / HTTP 分发、MCP 工具白名单与越权拒绝、模型别名 / 重试 / 回退、密钥配额 429、用量与费用看板、总览与审计日志、IM 频道（Webhook 会话上下文 / 停用校验 / Telegram 轮询收发 / 网关日志）、Mini Apps（CRUD / CSP 沙箱响应头 / 启停与公开访问 / MCP 工具 mini_app_list / get / create / update / delete 全流程、改名换 slug、错误校验、密钥 mcpTools 白名单只放开读工具、全局停用隐藏工具、日志不记录完整 HTML）、网关日志接口拆分（默认状态不含日志、`/api/gateway/logs` 单独返回、gzip 压缩与 Vary、静态资源缓存头、MCP 网关日志默认省略）以及备份恢复（导出 / WebDAV 上传下载 / 快照导入 / 网关日志还原）、Cherry Plus 网页 OAuth 登录（客户端 HMAC / PKCE / Ed25519 设备签名 / 本地回调 / 手动粘贴回调 / 模型权益过滤 / 登录后默认对外显示 / 单模型对外显示切换与闪电测速 / 额度池解析（订阅月与每日窗口）/ 401 刷新重放 / 409 幂等重放 / 429 配额错误 / 停用与退出撤销并清空额度快照 / 模型元数据同步 / 同步模型后恢复自动值并清除手动覆盖 / 恢复自动值重新同步）、模型路由组与自动故障转移（CRUD 校验 / `realModels` 包含内部模型 / 跨供应商优先级切换 / 重试 / 超时 / 429 / 400 不切换 / 权重随机 / 等权与加权轮询及开关 / 熔断打开跳过与半开恢复 / 手动重置 / 主动与手动健康检查 / 全成员不可用 503 / 监控统计与日志尝试明细 / 备份中包含模型路由组）、非对话模型兼容（自动用途元数据 / 按用途探测 Embeddings、Rerank、图像生成、语音转写与对话接口 / 上游 `/models` 自动推断）、知识库与记忆 Embedding 模型筛选（拒绝非向量模型、两页共用筛选列表）、手动添加 / 上游拉取立即按内置目录补全已知模型（gemini-3.5-flash-lite）且未知模型（gemini-helium）不编造参数、逐模型提供商重写（协议切换 / Base URL / 路径 / API Key / Headers / Body 实际生效、非法重写拒绝、恢复自动值与同步全部保留、`/v1/models` 不泄露）以及网关密钥复制与轮转（加密密文、复制明文、旧密钥失效、保留配置、无明文落盘）等），结束后自动清理，不触碰真实的 `data/`。

如需测试正在运行的实例：

```powershell
$env:SMOKE_BASE = "http://127.0.0.1:8787"
$env:SMOKE_ADMIN_TOKEN = "该实例的 CHERRY_WEB_ADMIN_TOKEN"   # 实例已启用管理鉴权时需要
pnpm smoke
```

`pnpm smoke` 自启实例时会自动生成临时管理员令牌并覆盖管理鉴权检查；针对已运行实例未提供 `SMOKE_ADMIN_TOKEN` 时会跳过管理鉴权测试。

---

## 安全说明与已知限制

- **管理鉴权**：未设置 `CHERRY_WEB_ADMIN_TOKEN` 时管理界面与管理 API 没有登录鉴权（视为本机可信环境），默认只监听 `127.0.0.1`。准备监听 `0.0.0.0` 或开放远程访问时，请设置足够强的 `CHERRY_WEB_ADMIN_TOKEN` 启用管理登录与 `/api/*` 令牌校验，并在前面加 HTTPS 反向代理或 VPN；`/v1/*` 与 `/mcp` 始终使用各自的网关密钥鉴权并开启 CORS。注意管理员令牌与网关密钥均以明文随请求头传输，不要在不可信网络直接暴露纯 HTTP 端口。
- **凭据加密**：供应商 API Key、逐模型提供商重写配置（含重写 API Key / Headers / Body）、MCP 环境变量与请求头、Cherry Cloud 设备私钥 / refreshToken / accessToken 使用 AES-256-GCM 加密后写入 `db.json`；密钥来自 `CHERRY_WEB_SECRET` 或自动生成的 `data/.secret.key`。请妥善保管数据目录；`/api/providers` 等管理接口会向本机界面回传密钥用于编辑，但 MCP 详情只显示掩码。
- **模型对外显示与访问控制**：`GET /v1/models`、`/api/gateway` 模型列表与 `/v1/*` 单模型解析只认可已启用供应商下开启了「对外显示」的模型，以及已启用的模型路由组；关闭「对外显示」的模型不能通过 `/v1/*` 直接调用（含 `providerId:modelId` 引用，均返回 404），但仍保持激活状态，可作为「模型路由组」成员调度，也可通过管理端 `POST /api/providers/:id/models/test` 测试连通性与耗时（受 `CHERRY_WEB_ADMIN_TOKEN` 保护）。模型路由组与单模型可以同名（启用中的模型路由组优先并覆盖同名单模型，停用或删除后单模型恢复），别名与对外显示模型、模型路由组互斥；旧 `group:` 请求仅作静默兼容且不出现在任何列表与界面中。
- **模型路由组与健康检查**：模型路由组配置与监控统计 / 最近事件写入 `data/db.json`；熔断、半开探测与健康状态仅保存在内存，服务重启后重置。开启主动健康检查会对每个成员周期性发起 `max_tokens=1` 的对话请求（消耗少量 Token/额度，且不写入 `/v1` 请求日志与用量，仅记入模型路由组事件）；熔断与健康检查只在单实例内生效，多实例部署时各实例独立统计。流式请求一旦开始输出便无法故障转移。`priority` / `weighted` / `round_robin` 的成员统计与日志中会记录每次成员尝试的错误摘要，可能包含上游错误信息。
- **Cherry Plus 登录与额度**：`GET /api/cherry-cloud` 只返回脱敏状态、账号显示名、套餐、模型目录与额度池快照（`quotaPools`：额度池名称、计量类型、币种、窗口的限额 / 已用 / 剩余单位与周期时间；不含任何 Token），绝不返回私钥、refreshToken 或 accessToken；额度快照保存在服务端 `db.json` 作为运行时状态，不写入备份，退出登录时清空，其数值与刷新时机以 Cherry Cloud 账号接口为准（免费独立模型的每日次数池不在该接口中）。管理端登录/回调/刷新/退出接口受 `CHERRY_WEB_ADMIN_TOKEN` 保护，审计日志不记录请求体（回调地址中的 `handoff_code` 不会落盘）。设备私钥与 refreshToken 等同于账号登录凭据：获取 `data/db.json` 与 `.secret.key` 即可离线刷新会话，请限制数据目录权限。退出登录会清除本地会话并尽力调用 Cherry Cloud 撤销当前会话；如怀疑泄露，请在 Cherry Cloud 账号中撤销设备会话。远程部署时手动粘贴的回调 URL 含一次性 `handoff_code`，请勿分享或保留在浏览器历史之外的不可信位置。
- **网关密钥**：新密钥同时保存 SHA-256 哈希与 AES-256-GCM 加密密文（`keyEnc`），持有管理员令牌的管理界面可通过 `GET /api/gateway/keys/:id/secret` 复制明文，或通过 `POST /api/gateway/keys/:id/rotate` 轮转（旧密钥立即失效，保留名称、配额、MCP 权限与调用统计）；`GET /api/gateway` 与 `/api/gateway/keys` 只返回前缀与状态，不返回明文或密文。旧版本创建且只有哈希的密钥无法找回明文，需先轮转一次。清空 `/v1` 网关日志会清零各密钥的模型调用计数；清空 MCP 日志会清零 MCP 调用计数。
- **MCP 聚合网关授权**：所有既有网关密钥在升级后默认 `mcpAccess = all`，即可以经 `/mcp` 访问全部已启用的 MCP 服务器；如给不同 Agent 发放不同密钥，请在「MCP 服务器」页顶部卡片按密钥收紧为「指定服务器」或「禁止访问」。聚合网关只暴露已启用且已连接的服务器，停用服务器或停用密钥立即生效。
- **MCP 聚合网关行为**：`/mcp` 为无状态模式（每个请求独立处理，不保留会话），工具调用会原样转发上游的 `content` / `isError` / `structuredContent`，不转发上游的进度通知与采样请求；资源 URI 会被改写为 `cherry-mcp://` 形式，工具 / Prompt / 资源名称按服务器前缀加命名空间；调用日志只保存目标、状态、耗时、错误与最多 300 字符的结果预览，不保存完整参数。
- **知识库数据**：文档正文、切片文本与向量以明文写入 `data/db.json`（向量不加密）；Embedding 请求通过已配置的供应商发给上游。知识库工具对具备 MCP 访问权限的密钥开放、可跨知识库检索，多团队共享实例时请按需停用知识库服务或收紧密钥授权。
- **提示词库、文档提取与 OCR**：提示词模板正文与标签以明文写入 `data/db.json`；`/v1/documents/extract` 在内存中解析上传的文档 / 图片（不落盘，OCR 会将内置语言数据复制到系统临时目录 `csw-ocr-tessdata`），受 8 MB 原始大小 / 24 MB 解压上限保护，会拒绝加密或压缩方式不支持的 ZIP 条目；解析与 OCR 结果会返回给调用方，其内容由调用方自行保管。PDF / 图片 OCR 仅在本机执行，不会把文件发给模型供应商。
- **IM 频道**：`POST /channels/<webhookToken>/message` 与 `/apps/*` 一样属于公开端点，仅凭频道令牌鉴权并开启 CORS，持有频道令牌即可调用对应模型并消耗额度（不受网关密钥配额限制，也不会记入任何网关密钥的调用次数；日志的 `keyName` 为 `IM 频道：<频道名>`）。Telegram Bot Token、频道令牌以明文保存在 `data/db.json`，请妥善保管数据目录；Telegram 轮询会把收到的消息发给所配置的 Bot API 地址（默认官方 `api.telegram.org`），如指向自建代理请注意数据去向。频道会话上下文仅在内存中保留，重启后清空。
- **Mini Apps**：HTML 以明文保存在 `data/db.json`，公开托管在 `/apps/<slug>` 并通过 CSP sandbox（不透明源、无 `allow-same-origin`）隔离管理界面存储；应用页面仍可发起网络请求（例如由用户在页面内填写网关密钥后调用 `/v1`），请勿在 Mini App 中硬编码长期有效的密钥或敏感信息。Mini App 页面内容由管理员或经授权的 AI 通过 MCP 编写，与服务端同源托管但脚本运行在独立源中；MCP 的 `mini_app_create` / `mini_app_update` / `mini_app_delete` 可修改托管内容，只在可信密钥上放开，或用 `mcpTools` 白名单限制为只读工具；聚合网关日志只记录操作摘要，不记录完整 HTML。
- **备份与同步**：导出的 JSON 快照包含明文供应商 API Key、WebDAV 密码、Telegram Bot Token、频道令牌、MCP 环境变量与知识库 / 记忆正文，请仅在可信位置保存并注意传输安全；建议使用 HTTPS WebDAV。`/api/backup/*` 与其他管理接口一样受管理员令牌保护。从快照导入会覆盖本机当前配置（除 WebDAV 配置、审计与用量计数等未包含字段），导入前请确认来源可信；快照里的模型别名、回退模型与重试次数会按当前规则校验 / 截断。
- **配额、审计与路由**：审计日志只记录方法、路径、状态、操作者与时间，不保存请求体或密钥；累计用量、配额计数、别名、回退策略与单价以明文写入 `data/db.json`。配额只作用于 `/v1`，不限制 `/mcp` 调用；重试与回退会增加上游调用次数，但日志与用量只记一次客户端请求。
- **Skills 与提示词**：Skill 正文、标签与提示词模板以明文写入 `data/db.json`；`skill_list` / `skill_get`、`promptlib__*` Prompts 与 `web_fetch` 等内置工具对所有具备 MCP 访问权限（且未被工具白名单限制）的密钥开放，可按需停用对应服务或用 `mcpTools` 收紧。
- **多模态接口**：图像生成、语音合成 / 转写、Rerank 与对话 / Embeddings 共用网关密钥与 `/v1` 日志（失败同样计数）；仅支持 OpenAI 兼容协议的供应商。语音转写会把上传的音频文件转发给所配置的上游供应商，请注意音频数据的去向。
- **定时任务与 Webhook**：入站 Webhook 令牌（`/hooks/<token>`）是访问凭证，持有它即可触发任务并消耗模型额度，需像网关密钥一样妥善保管；出站 Webhook 会把模型输出发送到配置的任意 http/https 地址（不做内网地址拦截，便于对接本地自动化服务与 IM 群机器人），请只配置可信地址。任务提示词与输出、运行日志会写入 `data/db.json`；调度器为单进程内存调度，多实例部署时会重复触发，请勿同时启动多个后端实例。
- **记忆数据**：记忆正文、命名空间、标签与向量同样以明文写入 `data/db.json`；省略 `namespace` 的 `memory_search` / `memory_list` 会覆盖全部命名空间，多 Agent 共享实例时请在 Agent 侧显式传入 `namespace`，或用不同网关密钥配合 MCP 访问控制。停用记忆服务后聚合网关不再暴露 `memory_*` 工具。
- **内置联网工具**：`web_search` 的搜索服务 API Key 与其他凭据一样加密保存；`web_fetch` 默认阻止抓取本机与内网地址（包括域名解析到内网的情况），仅设置 `WEB_TOOLS_ALLOW_PRIVATE=1` 才会放行，请勿在共享或对外开放的实例中启用该变量。内置工具对所有具备 MCP 访问权限的网关密钥生效，按密钥收紧 MCP 权限可选「指定服务器」或「禁止访问」。
- **MCP 子进程**：`stdio` 类型的服务器会以启动后端的用户权限在本机运行任意命令，请只添加可信来源的服务器。服务启动时会在后台自动连接所有「已启用」的 stdio / 远程 MCP 服务器（等同于启动对应子进程），停用即可阻止；聚合网关收到列表请求时也会触发连接，等待时间由 `MCP_GATEWAY_WAIT_MS` 控制。
- **MCP 连接**：需要本机可用的 `node` / `npx` / `uvx` 等命令；使用 `npx` 的模板首次启动需要联网下载包。部分服务器需要配置环境变量（如 `GITHUB_PERSONAL_ACCESS_TOKEN`），可在模板或手动配置中填写。
- **数据存储**：所有数据保存在单个 JSON 文件，适合个人本地使用，不适合多实例并发写入或大规模多人共享。
- **模型目录**：预设模型来自 `@cherrystudio/provider-registry` 的内置目录，仅作为推荐与默认值；不同账号实际可用模型以上游为准，可通过「从上游获取」或手动添加补充。
- **兼容范围**：网关提供 OpenAI Chat Completions、Responses（`/v1/responses`）、Embeddings、Images、Speech、Transcriptions、Rerank、文档文本提取与模型列表接口，Anthropic Messages 兼容的 `/v1/messages` 与 `/v1/messages/count_tokens`，以及 `/v1/skills` 分发接口；不包含 Moderations、Files、Batch 等其它 OpenAI 端点。文档提取支持 PDF 文本层与 OCR（扫描件 / 图片，依赖 `tesseract.js` 与内置英中语言包；PDF OCR 仅前 6 页，不保留版式 / 表格 / 公式，精度受图片质量影响）。Responses 接口不支持服务端会话状态（`store` / `previous_response_id`）与内置非 function 工具。MCP 聚合网关提供 Streamable HTTP（无状态、JSON 响应）的工具 / 资源 / Prompt，不包含资源订阅、采样、elicitation 与服务端主动通知。IM 频道只支持 Telegram Bot 长轮询与通用入站 Webhook，不包含企业微信 / 飞书 / 钉钉双向机器人协议；备份同步只支持手动快照与 WebDAV 单文件覆盖上传，不包含定时自动同步、增量同步或多设备冲突合并。Cherry Plus 网页登录使用 Cherry Cloud 桌面授权协议（客户端版本 `2.2.8`），属于非公开接口，可能随官方客户端升级而变化；当前只同步 `openai-chat-completions` 端点的已授权模型，不支持 Anthropic Messages 端点模型与 Embeddings，模型额度与可用性以 Cherry Cloud 账号权益为准。

重置数据：停止服务后删除 `data/db.json`（以及希望轮换加密密钥时的 `data/.secret.key`）即可。
