// presetManager.js - 预设系统
import { state, getPreset, upsertPreset, deletePreset, savePresets } from "./store.js";
import { genId, toast, downloadJson } from "./utils.js";

/** 列出所有预设（出厂预设置顶：扮演 → 小说 → 用户自定义） */
export function listPresets(){
  const FACTORY_ORDER = { preset_default: 0, preset_novel: 1 };
  return Object.values(state.presets).sort((a, b) => {
    const oa = FACTORY_ORDER[a.id] != null ? FACTORY_ORDER[a.id] : 99;
    const ob = FACTORY_ORDER[b.id] != null ? FACTORY_ORDER[b.id] : 99;
    if (oa !== ob) return oa - ob;
    return (a.name || "").localeCompare(b.name || "");
  });
}

/** 获取当前激活预设 */
export function getActivePreset(){
  return getPreset(state.ui.activePresetId) || getPreset("preset_default");
}

/** 切换激活预设 */
export function setActivePreset(id){
  if (!getPreset(id)){ toast("预设不存在", "err"); return false; }
  state.ui.activePresetId = id;
  return true;
}

/** 新建空白预设 */
export function createBlankPreset(name){
  return {
    id: genId("preset"),
    name: name || "新预设",
    description: "",
    temperature: 0.85,
    maxTokens: 1500,
    contextLimit: 8000,
    historyTail: 20,
    userName: "你",
    language: "zh",            // 中文优先（auto | zh | en | ja | ko | ru）
    suppressOOC: true,         // 末尾追加「禁止出戏」硬约束
    layers: {
      "01_core": "",
      "02_format": "",
      "03_char_intro": "{{char_description}}\n\n{{char_personality}}",
      "04_scenario": "{{char_scenario}}",
      "05_world": "{{lore_injected}}",
      "06_examples": "{{mes_example}}",
      "07_post": "{{char_post_history}}",
    },
    layerOrder: ["01_core","02_format","03_char_intro","04_scenario","05_world","06_examples","07_post"],
    layerEnabled: {
      "01_core": true, "02_format": true, "03_char_intro": true,
      "04_scenario": true, "05_world": true, "06_examples": true, "07_post": true,
    },
  };
}

/** 复制预设 */
export function duplicatePreset(id, newName){
  const src = getPreset(id);
  if (!src) return null;
  const copy = JSON.parse(JSON.stringify(src));
  copy.id = genId("preset");
  copy.name = newName || (src.name + " 副本");
  upsertPreset(copy);
  return copy;
}

/** 导出预设 */
export function exportPreset(id){
  const p = getPreset(id);
  if (!p) return;
  downloadJson(p, (p.name || "preset") + ".json");
}

/** 导入预设 */
export function importPreset(jsonText){
  try {
    const raw = JSON.parse(jsonText);
    if (!raw.layers || !raw.layerOrder) throw new Error("缺少 layers 或 layerOrder");
    const p = Object.assign(createBlankPreset(), raw);
    if (state.presets[p.id]) p.id = genId("preset"); // 避免 id 冲突
    upsertPreset(p);
    return p;
  } catch (e) {
    toast("导入预设失败：" + e.message, "err");
    return null;
  }
}

export { getPreset, upsertPreset, deletePreset };
