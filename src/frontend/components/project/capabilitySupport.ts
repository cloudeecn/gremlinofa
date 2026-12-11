/**
 * Backend capabilities that select choices name (`SelectChoice.capability`),
 * resolved to a support view the settings form renders, plus the accepted
 * record the form keeps under `<optionId>Accepted`.
 *
 * The only capability kind today is `jsEngine:<mode>`, the javascript tool's
 * V8 engines. This is the one frontend module that knows it: the settings
 * view renders `CapabilitySupport` and `CapabilityReview`, texts included,
 * without knowing what they describe. The record helpers are the shared ones
 * the server's per-call check reads (`jsEngineSupport.ts`), and
 * `reviewRecord` follows the server's decision order (`resolveEngine`, then
 * `executeOnV8` in `jsTool.ts`), so what the user accepts here is what the
 * server checks.
 */

import { gremlinClient } from '../../client';
import {
  JS_LAYERS,
  JS_LAYER_IDS,
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  isJsLayerId,
  parseAcceptedRecord,
  parseJsEngineCapability,
  type JsEngineSupport,
  type JsLayerId,
  type JsLayerStatus,
  type V8EngineMode,
} from '../../../shared/protocol/jsEngineSupport';
import type { SelectChoice, ToolOptionValue } from '../../../shared/protocol/types';

/** One protection layer of a capability, as the backend found it. */
export interface CapabilityLayer {
  id: string;
  name: string;
  description: string;
  on: boolean;
  /** Why it's off */
  reason?: string;
  /** How to turn it on */
  fix?: string[];
  /** Set when accepting leaves this layer out of the record: why */
  notAccepted?: string;
}

export interface CapabilitySupport {
  supported: boolean;
  /** Why it's unsupported */
  reason?: string;
  /** How to get it supported */
  fix?: string[];
  /** Host facts worth showing either way */
  notes?: string[];
  layers: CapabilityLayer[];
}

/** Support per capability id. A capability this module doesn't know is absent. */
export type CapabilitySupportMap = Record<string, CapabilitySupport>;

/** A layer named in an accepted record. */
export interface AcceptedLayer {
  id: string;
  name: string;
}

/** What the settings form shows for a record that needs the user. */
interface ReviewText {
  title: string;
  body: string;
  /** What the Accept button does; null when accepting would store the same record. */
  acceptLabel: string | null;
}

/**
 * The stored record of the selected choice against the current support.
 * Anything but `accepted` means code doesn't run the way the choice says:
 *
 * - `no-record`: no record, a malformed one, or one for another value (an
 *   import or an older client set the option without accepting). The server
 *   refuses to run.
 * - `unsupported-record`: accepted while unsupported, so the server runs
 *   QuickJS, and keeps doing so after `supportedNow` turns true, until the
 *   user accepts the layers (Accept, or picking it again).
 * - `dropped`: accepted layers that are off now. The server refuses to run.
 * - `mode-unavailable`: accepted with layers, unsupported now. The server
 *   refuses to run.
 */
export type CapabilityReview =
  | { state: 'accepted' }
  | ({ state: 'no-record' } & ReviewText)
  | ({ state: 'unsupported-record'; supportedNow: boolean } & ReviewText)
  | ({ state: 'dropped'; accepted: AcceptedLayer[]; missing: CapabilityLayer[] } & ReviewText)
  | ({ state: 'mode-unavailable'; accepted: AcceptedLayer[] } & ReviewText);

const UNKNOWN_LAYER_NOTE =
  "Accepting doesn't cover this layer: this client doesn't know it, so the server won't hold the project to it. Update the app to include it.";

function layerView(layer: JsLayerStatus): CapabilityLayer {
  if (isJsLayerId(layer.id)) return { ...JS_LAYERS[layer.id], ...layer };
  // A newer server can report a layer this client has no name for. Records
  // hold known ids only, so the user mustn't think they accept this one.
  return { name: layer.id, description: '', ...layer, notAccepted: UNKNOWN_LAYER_NOTE };
}

/** A mode the backend's answer leaves out, as a backend older than this client would. */
const UNREPORTED_MODE: CapabilitySupport = {
  supported: false,
  reason: "The backend didn't report this engine; it may be older than this client.",
  fix: ['Update the GremlinOFA server.'],
  layers: [],
};

function jsEngineSupportView(support: JsEngineSupport): CapabilitySupport {
  return { ...support, layers: support.layers.map(layerView) };
}

/**
 * Fetch support for the given capabilities. `recheck` asks the backend to
 * probe again instead of answering from its cache. Capabilities of no known
 * kind are left out, and with none known nothing is fetched.
 */
export async function loadCapabilitySupport(
  capabilities: readonly string[],
  recheck: boolean
): Promise<CapabilitySupportMap> {
  const jsEngineModes = capabilities.flatMap(capability => {
    const mode = parseJsEngineCapability(capability);
    return mode ? [{ capability, mode }] : [];
  });
  if (jsEngineModes.length === 0) return {};
  const support = await gremlinClient.getJsEngineSupport(recheck);
  return Object.fromEntries(
    jsEngineModes.map(({ capability, mode }) => [
      capability,
      support[mode] ? jsEngineSupportView(support[mode]) : UNREPORTED_MODE,
    ])
  );
}

/**
 * The V8 mode a choice picks, when its capability is that mode's. A choice
 * whose value and capability disagree has no acceptance logic: the server
 * compares the record with the option's value, the support describes the
 * capability.
 */
function jsEngineModeOf(choice: SelectChoice): V8EngineMode | null {
  if (!choice.capability) return null;
  const mode = parseJsEngineCapability(choice.capability);
  return mode !== null && choice.value === mode ? mode : null;
}

function jsEngineSupportOf(support: CapabilitySupport): JsEngineSupport {
  return {
    supported: support.supported,
    layers: support.layers.flatMap(layer =>
      isJsLayerId(layer.id) ? [{ id: layer.id, on: layer.on }] : []
    ),
  };
}

function acceptedLayers(ids: readonly JsLayerId[]): AcceptedLayer[] {
  return JS_LAYER_IDS.filter(id => ids.includes(id)).map(id => ({ id, name: JS_LAYERS[id].name }));
}

function jsRecord(mode: V8EngineMode, support: CapabilitySupport): string {
  return formatAcceptedRecord(acceptedRecordFromSupport(mode, jsEngineSupportOf(support)));
}

/**
 * Whether picking `choice` records an acceptance: its capability is one this
 * module knows, matching its value. Only such a pick waits for support.
 */
export function recordsAcceptance(choice: SelectChoice): boolean {
  return jsEngineModeOf(choice) !== null;
}

/**
 * The record picking `choice` stores, given the support the user is looking
 * at: the layers on now, or `<value>|unsupported`. Null when the choice has no
 * capability this module knows.
 */
export function recordFor(choice: SelectChoice, support: CapabilitySupport): string | null {
  const mode = jsEngineModeOf(choice);
  return mode ? jsRecord(mode, support) : null;
}

const ACCEPT_LAYERS = 'Accept current layers';
const ACCEPT_UNSUPPORTED = 'Accept as unsupported (runs QuickJS)';

const NEVER_ACCEPTED =
  "The engine is set without an accepted set of sandbox layers (an import or an older client can do that), so code won't run on it.";

/**
 * `recordValue` (the stored `<optionId>Accepted`) against the current support
 * of the selected `choice`. Null when the choice has no capability this
 * module knows.
 *
 * Same order as the server: an unsupported record for this value runs
 * QuickJS (`resolveEngine`), then a missing or foreign record refuses, then
 * an unsupported mode, then missing layers. The server compares against the
 * layers verified on the engine host it leases; the probe answer here is what
 * a fresh spawn gets, and a spawn that finds a layer off rewrites it.
 */
export function reviewRecord(
  choice: SelectChoice,
  recordValue: ToolOptionValue | undefined,
  support: CapabilitySupport
): CapabilityReview | null {
  const mode = jsEngineModeOf(choice);
  if (!mode) return null;
  const record = parseAcceptedRecord(recordValue);
  const fresh = jsRecord(mode, support);
  const acceptLabel =
    fresh === recordValue ? null : support.supported ? ACCEPT_LAYERS : ACCEPT_UNSUPPORTED;

  if (record?.unsupported && record.mode === mode) {
    return support.supported
      ? {
          state: 'unsupported-record',
          supportedNow: true,
          title: 'Accepted as unsupported; supported now',
          body: "Code still runs on QuickJS: this engine was accepted while it couldn't run here. Accept the current layers to switch to it.",
          acceptLabel,
        }
      : {
          state: 'unsupported-record',
          supportedNow: false,
          title: 'Accepted as unsupported',
          body: 'Code runs on QuickJS. Once the engine can run here, Re-check, then accept its layers to switch to it.',
          acceptLabel,
        };
  }
  if (!record || record.unsupported || record.mode !== mode) {
    return {
      state: 'no-record',
      title: 'Sandbox layers never accepted',
      body: support.supported
        ? `${NEVER_ACCEPTED} Accept the current layers, or pick another engine.`
        : `${NEVER_ACCEPTED} Accept it as unsupported, which runs QuickJS, or pick another engine.`,
      acceptLabel,
    };
  }
  if (!support.supported) {
    return {
      state: 'mode-unavailable',
      accepted: acceptedLayers(record.layers),
      title: 'Accepted engine unavailable',
      body: "The engine can't run here now (see above), so code won't run until you accept it as unsupported, which runs QuickJS, or pick another engine.",
      acceptLabel,
    };
  }
  const missingIds = record.layers.filter(
    id => !support.layers.some(layer => layer.id === id && layer.on)
  );
  if (missingIds.length === 0) return { state: 'accepted' };
  const missing = JS_LAYER_IDS.filter(id => missingIds.includes(id)).map(
    id => support.layers.find(layer => layer.id === id) ?? { id, ...JS_LAYERS[id], on: false }
  );
  return {
    state: 'dropped',
    accepted: acceptedLayers(record.layers),
    missing,
    title: 'Sandbox weaker than accepted',
    body: "Code won't run until you accept the current layers or pick another engine.",
    acceptLabel,
  };
}
