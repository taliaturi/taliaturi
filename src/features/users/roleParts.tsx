import type { ReactNode } from "react";
import type { RoleRef } from "../../services/mongoApiService";
import { ROLE_DESCRIPTION, roleKey, toggleRole } from "./userForm";

export const checkboxClass = "mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]";

export function RoleName({ role, database }: { role: RoleRef; database: string }) {
  return (
    <span className="font-mono text-xs">
      {role.role}
      {role.db !== database && <span className="text-subtle"> on {role.db}</span>}
    </span>
  );
}

export interface RoleChecklistProps {
  database: string;
  choices: RoleRef[];
  selected: RoleRef[];
  onChange: (roles: RoleRef[]) => void;
  // What the custom roles of `database` allow, by name; built-in roles have their own description.
  descriptions?: Record<string, string>;
}

export function RoleChecklist({ database, choices, selected, onChange, descriptions }: RoleChecklistProps) {
  const selectedKeys = new Set(selected.map(roleKey));

  return (
    <div className="max-h-56 overflow-y-auto rounded-md border py-1">
      {choices.map((role) => (
        <label key={roleKey(role)} className="flex cursor-pointer items-start gap-2 px-3 py-1 hover:bg-hover">
          <input
            type="checkbox"
            className={checkboxClass}
            checked={selectedKeys.has(roleKey(role))}
            onChange={() => onChange(toggleRole(selected, role))}
          />
          <span className="min-w-0">
            <RoleName role={role} database={database} />
            {role.db === database && (ROLE_DESCRIPTION[role.role] ?? descriptions?.[role.role]) && (
              <span className="block text-xs text-subtle">
                {ROLE_DESCRIPTION[role.role] ?? descriptions?.[role.role]}
              </span>
            )}
          </span>
        </label>
      ))}
    </div>
  );
}

export function Footer({ children }: { children: ReactNode }) {
  return <div className="flex items-center justify-end gap-2 border-t px-5 py-3">{children}</div>;
}
