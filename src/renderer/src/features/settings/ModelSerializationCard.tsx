import { useEffect, useState } from 'react';
import type { ProviderSettings } from '../../../../shared/ai';
import type { ModelSerializationSettings } from '../../../../shared/limits';
import { Toggle } from '../../components/ui/Toggle';
import { providerService } from '../../services/providerService';
import { errorText } from '../../utils/errors';

export function ModelSerializationCard({
  value,
  disabled,
  onChange,
}: {
  value: ModelSerializationSettings;
  disabled: boolean;
  onChange: (value: ModelSerializationSettings) => void;
}) {
  const [providers, setProviders] = useState<ProviderSettings[] | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let disposed = false;
    void providerService.list().then(
      (result) => {
        if (disposed) return;
        setProviders(result);
        setError('');
      },
      (caught) => {
        if (!disposed) setError(errorText(caught));
      },
    );
    return () => {
      disposed = true;
    };
  }, [retry]);

  const groups = (providers ?? []).map((provider) => {
    const models = new Map((provider.models ?? []).map((model) => [model.id, model.name]));
    if (provider.defaultModel && !models.has(provider.defaultModel))
      models.set(provider.defaultModel, provider.defaultModel);
    return { id: provider.id, name: provider.name, models };
  });
  // Keep stale selections visible and removable after a model or provider is deleted.
  if (providers)
    for (const selected of value.models) {
      let group = groups.find((item) => item.id === selected.providerId);
      if (!group) {
        group = { id: selected.providerId, name: 'Unavailable provider', models: new Map() };
        groups.push(group);
      }
      if (!group.models.has(selected.modelId))
        group.models.set(selected.modelId, `${selected.modelId} (no longer configured)`);
    }

  return (
    <div className="limits-card limits-model-card">
      <div className="limits-card-heading">
        <h4>
          <label htmlFor="model-serialization">Run selected models one at a time</label>
        </h4>
        <p id="model-serialization-help">
          Only one selected model can generate at a time across all workspaces. Requests to that
          model can run together up to your overall AI limit. Other selected models wait.
        </p>
      </div>
      <Toggle
        id="model-serialization"
        aria-describedby="model-serialization-help"
        checked={value.enabled}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, enabled: event.target.checked })}
      />
      {value.enabled && (
        <div className="limits-model-selection">
          <p className="ai-caption">
            Choose local models that should take turns. Leave cloud models and any local models that
            can run together unselected. Multiple requests to the same selected model can run
            together within your maximum concurrent AIs.
          </p>
          {error ? (
            <p role="alert" className="ai-alert">
              Could not load models: {error}{' '}
              <button type="button" className="text-button" onClick={() => setRetry((n) => n + 1)}>
                Try again
              </button>
            </p>
          ) : providers === null ? (
            <p className="ai-caption" role="status">
              Loading models…
            </p>
          ) : (
            <>
              {groups
                .filter((group) => group.models.size > 0)
                .map((group) => (
                  <fieldset key={group.id} className="limits-model-group" disabled={disabled}>
                    <legend>{group.name}</legend>
                    {[...group.models].map(([modelId, name]) => {
                      const checked = value.models.some(
                        (model) => model.providerId === group.id && model.modelId === modelId,
                      );
                      return (
                        <label key={modelId} className="limits-model-option">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(event) =>
                              onChange({
                                ...value,
                                models: event.target.checked
                                  ? [...value.models, { providerId: group.id, modelId }]
                                  : value.models.filter(
                                      (model) =>
                                        model.providerId !== group.id || model.modelId !== modelId,
                                    ),
                              })
                            }
                          />
                          <span>
                            {name}
                            {name !== modelId && <small>{modelId}</small>}
                          </span>
                        </label>
                      );
                    })}
                  </fieldset>
                ))}
              {!groups.some((group) => group.models.size > 0) && (
                <p className="ai-caption">Add models in Providers to select them here.</p>
              )}
              {!value.models.length && (
                <p className="ai-caption">
                  No models selected. All models use the overall AI limit.
                </p>
              )}
            </>
          )}
          <p className="ai-caption">
            Prevents different selected models from generating together in Mukai. A different
            selected model starts after all requests to the current model finish. Your local model
            server controls when models are unloaded from memory.
          </p>
        </div>
      )}
    </div>
  );
}
