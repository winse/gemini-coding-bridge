# 儿童古诗词动画创作风格与分镜配方指南

本指南总结了高完播率儿童古诗词启蒙动画（参考《毛豆爱古诗》系列《静夜思》《春晓》《小儿垂钓》等样片的节奏、影调与叙事规律）的核心创作方法，并将其落地为 **Gemini + Google Flow + `assemble_poem.py`** 可复用的 60~90 秒儿童故事剧场版生产模板。

> 适用场景：面向 3~8 岁儿童的古诗词启蒙短视频。相比“4 句诗硬切 4 个空镜”的成人水墨氛围片，本指南强调**先演童趣故事、再出诗句点题、片尾慢读巩固**。

---

## 1. 儿童启蒙动画六大核心特征

| 维度 | 高留存儿童启蒙规范 | 需避免的成人向误区 |
| :--- | :--- | :--- |
| **画幅与时长** | **16:9 横屏**（电视/平板友好）；AI 剧场版控制在 **60~90 秒（8~10 镜）** | 仅 16 秒 4 镜空镜，故事未展开即结束 |
| **切镜节奏** | **4~6 秒一切镜**，前 15 秒连续动作钩子（打喷嚏、起风下雨、惊奇指认）锁住注意力 | 长镜头慢推、缺乏动作反差，低龄儿童 3 秒走神 |
| **色彩与明度** | 明亮柔和、护眼低刺眼；**即使是夜景也保持中等偏亮**（亮度中位 `YAVG ≈ 125~135`，底色柔和、月光/灯笼局部暖亮） | 成人冷暗水墨、大面积死黑或压抑灰调 |
| **角色机制** | **“好奇小孩 + 亲切诗人长辈”双人搭档**（如“小宝 + 李白叔叔/孟叔叔”），有称呼、有问答、有表情互动 | 单一沉默背影诗人，缺少儿童代入视角 |
| **叙事公式** | **趣味钩子 → 生活具象化 → 诗句点题 → 整首慢读复盘** | 开门见山干背诗，不解释“诗人为什么这么写” |
| **听觉密度** | 全片几乎零冷场：**口语对话 + 趣味拟声词（喷嚏、风声、鸟鸣、水花）+ 轻快 BGM** | 单一平淡旁白 + 稀疏冷清配乐 |

---

## 2. 四段式剧本结构与 8 镜节奏模板

AI 视频不必硬凑 3~5 分钟长片，采用 **8 镜（每镜 6~8 秒，总长约 60~75 秒）** 即可完整保留儿童动画的“故事 + 情绪 + 复盘”骨架：

| 阶段 | 镜号 | 叙事任务 | 画面与声音设计要点 |
| :--- | :--- | :--- | :--- |
| **① 趣味钩子** | 01 | 用孩子秒懂的物理感官切入 | 夸张可爱动作 + 拟声词（如秋夜缩脖子打大喷嚏、窗外刮风下雨担心小花） |
| **② 诗句入画** | 02~03 | 顺带引出前两句诗，制造“误会与揭秘” | 画面直接解释字面意象（如手摸地板发现不冰、不是真霜，而是奶油色月光） |
| **③ 生活具象** | 04 | 把抽象情感翻译成孩子懂的日常 | 用半透明气泡/梦境云朵呈现：热腾腾的饭菜、贴心小伙伴、暖呼呼的大棉被、妈妈的笑脸 |
| **④ 情绪点题** | 05~06 | 顺理成章点出后两句诗 | 双人并排望月/互动安慰，情绪温暖治愈而非沉重悲伤 |
| **⑤ 整首复盘** | 07~08 | 完整慢读整首诗巩固记忆 | 全景温馨收束，清晰展示《诗名》朝代·作者，逐句朗诵并高亮带调拼音字幕 |

### 示例：8 镜儿童剧场版《静夜思》分镜骨架

1. **镜 01（钩子）**：秋夜微凉，小宝缩着脖子打出一个夸张大喷嚏，指着地上一片亮白惊呼“下雪啦！”。
2. **镜 02（床前明月光）**：李白叔叔笑着推开木窗棂，圆圆的奶油大月亮洒进温暖银光，照亮整片木地板。
3. **镜 03（疑是地上霜）**：小宝好奇蹲下用小手摸地板，眨巴大眼睛发现一点都不冰手，恍然大悟咯咯笑起来。
4. **镜 04（思乡具象）**：窗外软云飘过，发光泡泡里浮现家乡香喷喷的饭菜、一起玩耍的小伙伴和暖呼呼的大被子。
5. **镜 05（举头望明月）**：小宝和李白叔叔并排仰头，天上又大又圆的月亮像一盏柔和发光的大灯笼。
6. **镜 06（低头思故乡）**：李白叔叔轻轻低头微笑，小宝抱住他的衣袖安慰：“月亮也会把想念带回家呀！”
7. **镜 07（复盘前半）**：温馨月夜全景缓推，完整慢读标题、作者及“床前明月光，疑是地上霜”。
8. **镜 08（复盘后半）**：窗内暖灯与窗外满月交相辉映，完整慢读“举头望明月，低头思故乡”，温暖淡出。

---

## 3. 视觉 `style_lock` 与双角色资产卡规范

### 3.1 推荐 `style_lock` 与 `negative_constraints`

```json
{
  "defaults": {
    "aspect_ratio": "16:9",
    "image_model": "nano-banana-2",
    "video_model": "veo-3.1-fast",
    "candidates_per_shot": 1
  },
  "style_lock": "Warm 2D Chinese children's picture-book animation, charming rounded chibi characters with expressive big eyes, clean soft warm ink outlines, gentle gouache and watercolor texture, bright eye-friendly lighting, cozy indigo night sky balanced with warm golden lantern glow and creamy silver moonlight, cheerful studio animation aesthetic, widescreen 16:9, smooth lively motion, no text, no watermark",
  "negative_constraints": "dark gloomy realism, horror, scary shadows, adult photorealistic portrait, muted depressing palette, modern objects, neon, text, watermark, subtitles, logo, blurry, extra limbs, inconsistent face, stiff static frame"
}
```

### 3.2 双角色资产卡（`characters`）锁定跨镜一致

每套古诗系列固定 1 位常驻儿童主角（便于孩子建立熟悉感），每首诗配 1 位圆润可爱的 Q 版诗人长辈。先生成定妆照放入参考路径，在各镜 `character_refs` 中显式引用：

```json
"characters": [
  {
    "id": "kid_xiaobao",
    "ref_path": "refs/kid_xiaobao.png",
    "prompt_desc": "A cheerful 5-year-old Chinese child with double topknot buns tied with red ribbons, big sparkling eyes, rosy cheeks, wearing a soft mint-green Tang-style tunic and warm yellow vest, rounded storybook proportions"
  },
  {
    "id": "poet_libai",
    "ref_path": "refs/poet_libai.png",
    "prompt_desc": "A friendly gentle Tang dynasty poet uncle with a neat topknot, warm smiling eyes, soft short beard, wearing a clean sky-blue and cream linen robe, approachable storybook character design"
  }
]
```

---

## 4. 交给 Gemini 生成分镜的 Prompt 模板

在启动新诗项目前，可将下方提示词直接发给 Gemini（替换诗名与作者即可）：

> 请按《儿童古诗词动画创作风格与分镜配方指南》为《{诗名}》（{朝代}·{作者}）生成一份符合 FlowStudio `schema_version: "1.0"` 的 `manifest.json`：
> 1. 采用 16:9 横屏、温暖 2D 国风儿童绘本动画风格，夜景保持柔和明亮，不要暗黑写实。
> 2. 固定双角色：常驻 5 岁小孩“小宝”（`kid_xiaobao`）与亲切的 Q 版“{作者}叔叔”。
> 3. 设计 8 个镜头（每镜 6 秒）：镜 01 用童趣生活动作做开场钩子；镜 02~03 演前两句并制造直观趣味；镜 04 将古诗情感具象化为孩子能共情的日常画面；镜 05~06 点题后两句；镜 07~08 温馨全景收束并做整首诗复盘。
> 4. 逐字校对多音字并输出 `pinyin_tokens`，画面下方预留字幕区，严禁在画面内生成文字或水印。
> 5. 每镜分别写 `image_prompt`、`video_prompt`（动作鲜活、每镜聚焦 1~2 个清晰互动）与 `audio_prompt`（包含具体拟声词与轻快儿童国风配乐）。
> 先只输出 JSON，不要调用生成工具。

---

## 5. 后制管线对接与演进规划（`manifest.rs` / `assemble_poem.py`）

### 5.1 当前管线即时用法

- **配音**：优先用亲子原声或双人分角录音放入 `04_audio_sub/{shot_id}_custom.wav`（如家长读诗人、孩子读小宝，沉浸感最强）；未录音镜头自动走 TTS 兜底。
- **混音**：保留 Veo 原生拟声/环境音（默认 `-16dB` 闪避），确保画面喷嚏、风声、流水声与人声融合不冷场。
- **字幕**：当前 `assemble_poem.py` 按每镜 `pinyin_tokens` 渲染双层带调拼音 `.ass` 字幕；剧情铺垫镜头若暂不需拼音，可将 `pinyin_tokens` 留空或仅在点题/复盘镜填入古诗拼音。

### 5.2 计划扩展字段（Phase 6：故事对白与古诗拼音分离）

为让“白话演故事”和“古诗学拼音”在同一套自动化脚本中无缝衔接，后续在 `FlowShotDef` 与 `assemble_poem.py` 中新增以下**可选向后兼容字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `narration_text` | `string?` | 剧情口语台词/旁白；缺省时回退使用 `line_cn`，使故事镜可读童趣白话而不强塞古诗拼音 |
| `speaker` | `"kid" \| "poet" \| "narrator"` | 说话角色标识，供 TTS 映射到不同音色（童声 / 温和男声 / 亲切女声），实现双人对话感 |
| `subtitle_mode` | `"poem_pinyin" \| "story_cn" \| "none"` | `poem_pinyin` 渲染双层带调拼音古诗字幕；`story_cn` 渲染大号圆润白话字幕；`none` 纯净画面 |
