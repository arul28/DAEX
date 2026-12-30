import React from "react";
import { Field } from "../../videos/ios/End";

export { Field };

/** Flat colour fields, one per scene. Violet is the opening field. */
export const FIELDS = {
  violet: { from: "#7f60ff", to: "#5b38ef" },
  blue: { from: "#45bdf7", to: "#156fe6" },
  pink: { from: "#f77fc0", to: "#cf3f98" },
  green: { from: "#1fc98a", to: "#0b8a5e" },
  orange: { from: "#ffab45", to: "#e0690f" },
} as const;

export type FieldName = keyof typeof FIELDS;

export const SceneField: React.FC<{ name: FieldName }> = ({ name }) => <Field from={FIELDS[name].from} to={FIELDS[name].to} />;

export const ROOT_BG = "#5b38ef";
