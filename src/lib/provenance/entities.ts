import "server-only";
import type { ProvenanceEntityType } from "@/generated/prisma";
import { type AssetInput, assetEntity } from "./asset";
import { type NotificationInput, notificationEntity } from "./notification";
import type { EntityDefinition, FieldWithMark, ModelScalars } from "./types";
import {
  type WorkOrderInput,
  type WorkOrderSets,
  workOrderEntity,
} from "./work-order";

export const ENTITIES = {
  ASSET: assetEntity,
  WORK_ORDER: workOrderEntity,
  NOTIFICATION: notificationEntity,
} as const satisfies Record<
  ProvenanceEntityType,
  // biome-ignore lint/suspicious/noExplicitAny: each entity is for its own model
  EntityDefinition<any>
>;

export type TrackedEntityType = keyof typeof ENTITIES;

/** What a write states about an entity's columns. */
export interface EntityInputs {
  ASSET: AssetInput;
  WORK_ORDER: WorkOrderInput;
  NOTIFICATION: NotificationInput;
}

/** What creating an entity states: its columns, and the members of its sets. */
export interface CreateInputs extends EntityInputs {
  WORK_ORDER: WorkOrderInput & WorkOrderSets;
}

type Definition<E extends TrackedEntityType> = (typeof ENTITIES)[E];
type Groups<E extends TrackedEntityType> = Definition<E>["groups"];
type GroupedField<E extends TrackedEntityType> = {
  [G in keyof Groups<E>]: Groups<E>[G] extends readonly (infer Field)[]
    ? Field
    : never;
}[keyof Groups<E>];

/**
 * What a write path can be allowed to apply: a field, or a whole field group.
 * A field in a group can't be named alone.
 */
export type ApplyUnit<E extends TrackedEntityType> = E extends TrackedEntityType
  ? Extract<
      | keyof Groups<E>
      | Exclude<
          Extract<
            FieldWithMark<Definition<E>["fields"], "tracked">,
            keyof ModelScalars<Definition<E>["model"]>
          >,
          GroupedField<E>
        >,
      string
    >
  : never;
