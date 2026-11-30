import { ref, computed } from "vue";
import { getActivePinia } from "pinia";
import { useConfigStore } from "@/stores/configStore.js";
import { client, config } from "@/lib/runtime.js";

export function useInputLLMOptions({ activeContactor }) {
  const localSelectedOption = ref(null);
  const selectedOption = computed({
    get: () =>
      activeContactor.value?.platform === "agent"
        ? activeContactor.value.options?.model ||
          activeContactor.value.options?.base?.model ||
          null
        : localSelectedOption.value,
    set: (value) => {
      if (activeContactor.value?.platform !== "agent")
        localSelectedOption.value = value;
    },
  });
  const openaiModels = ref(null);
  const onebotPresets = ref(config.onebotConfig?.textwraper?.options || []);

  const initLLMExtraOptions = () => {
    // 优先从 Pinia configStore 读取（SSOT 事实源），向后兼容 fallback 到 client.config.getLlmModels()
    let allModels = {};
    if (getActivePinia()) {
      const configStore = useConfigStore();
      if (configStore.models && Object.keys(configStore.models).length > 0) {
        allModels = configStore.models;
      }
    }
    if (!allModels || Object.keys(allModels).length === 0) {
      allModels = client.config.getLlmModels() || {};
    }

    openaiModels.value = Object.entries(allModels).map(([provider, models]) => {
      const modelGroups = Array.isArray(models) ? models : [];
      return {
        value: provider,
        label: provider,
        children: modelGroups.map((modelGroup) => {
          return {
            value: modelGroup.owner,
            label: modelGroup.owner,
            children: (modelGroup.models || []).map((model) => {
              return { value: model, label: model };
            }),
          };
        }),
      };
    });
  };

  const getOpenaiModelArray = (model) => {
    let owner = client.config.getModelOwner(model);
    if (!owner && getActivePinia()) {
      const configStore = useConfigStore();
      if (configStore.models) {
        for (const groups of Object.values(configStore.models)) {
          if (Array.isArray(groups)) {
            for (const g of groups) {
              if (g.models && g.models.includes(model)) {
                owner = g.owner;
                break;
              }
            }
          }
          if (owner) break;
        }
      }
    }
    return [owner, model];
  };

  const getOnebotPreset = () => {
    const preset = onebotPresets.value
      .reduce((acc = [], item) => {
        const arr = item.children ?? [item];
        return [...acc, ...arr];
      }, [])
      .find((child) => child.value == selectedOption.value)?.preset;
    return preset;
  };

  const wrapText = (rawText) => {
    const preset = getOnebotPreset();
    if (!selectedOption.value || !preset) return rawText;
    const testText = "{xxx}";
    return preset.replace(testText, rawText);
  };

  const loadSelected = () => {
    const contactor = activeContactor.value;
    if (!contactor) return;
    if (contactor.platform === "onebot") {
      if (contactor.preset) {
        selectedOption.value = contactor.preset;
      } else {
        selectedOption.value = null;
      }
    } else {
      initLLMExtraOptions();
      selectedOption.value =
        contactor.platform === "agent"
          ? contactor.options?.model || contactor.options?.base?.model
          : contactor.options?.base?.model;
    }
  };

  const getWraperName = () => {
    const contactor = activeContactor.value;
    if (!contactor) return "";
    const preset = getOnebotPreset();
    if (contactor.platform === "onebot" && preset) {
      if (!selectedOption.value) return "";
      return preset.replace("#", "").replace("{xxx}", "");
    }
    return "";
  };

  const extraOptions = computed(() => {
    const contactor = activeContactor.value;
    if (!contactor) return [];
    if (["openai", "agent"].includes(contactor.platform)) {
      return openaiModels.value || [];
    } else {
      return onebotPresets.value || [];
    }
  });

  return {
    selectedOption,
    openaiModels,
    onebotPresets,
    extraOptions,
    initLLMExtraOptions,
    getOpenaiModelArray,
    getOnebotPreset,
    wrapText,
    loadSelected,
    getWraperName,
  };
}
