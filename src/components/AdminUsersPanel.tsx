import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Users } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { pgAssignUserRoleServerFn, pgListAdminUsersServerFn } from "@/lib/postgres-workflows";
import { formatTimestamp, type SupportedLanguage } from "@/lib/preferences";
import { USER_ROLES, type UserRole } from "@/lib/rbac";
import { getLocalizedRoleMeta } from "@/lib/workspace-copy";

export function AdminUsersPanel({
  currentUserId,
  language,
  timezone,
}: {
  currentUserId: string;
  language: SupportedLanguage;
  timezone: string;
}) {
  const es = language === "es";
  const queryClient = useQueryClient();
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ["meetshield", "pg-admin-users"],
    queryFn: () => pgListAdminUsersServerFn(),
  });

  async function handleRoleChange(userId: string, nextRole: UserRole) {
    setUpdatingId(userId);
    try {
      const updatedList = await pgAssignUserRoleServerFn({ data: { userId, role: nextRole } });
      queryClient.setQueryData(["meetshield", "pg-admin-users"], updatedList);
      toast.success(es ? `Rol actualizado a ${nextRole}.` : `Role updated to ${nextRole}.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not assign user role.");
    } finally {
      setUpdatingId(null);
    }
  }

  return (
    <section
      className="rounded-xl border border-border bg-card p-6"
      aria-label={es ? "Administración de usuarios y roles" : "User and role administration"}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-4">
        <div className="flex items-center gap-2">
          <Users className="size-4 text-primary" aria-hidden="true" />
          <h3 className="text-sm font-semibold">
            {es ? "Administración de usuarios (PostgreSQL)" : "Workspace User Administration"}
          </h3>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void usersQuery.refetch()}
          aria-label={es ? "Actualizar usuarios" : "Refresh users"}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        {es
          ? "Solo los administradores pueden reasignar roles. Cada cambio queda registrado en la auditoría inmutable."
          : "Only administrators can reassign roles. Changes pass the database role guard and append an immutable audit event."}
      </p>

      {usersQuery.isError ? (
        <p className="mt-4 text-xs text-destructive" role="alert">
          {es ? "No se pudo cargar la lista de usuarios." : "Could not load workspace users."}
        </p>
      ) : (
        <div className="mt-4 divide-y divide-border rounded-lg border border-border">
          {(usersQuery.data ?? []).map((u) => {
            const isSelf = u.id === currentUserId;
            const roleMeta = getLocalizedRoleMeta(u.role, language);
            return (
              <div
                key={u.id}
                className="flex flex-col justify-between gap-3 px-4 py-3 sm:flex-row sm:items-center"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-medium">{u.name}</p>
                    <Badge variant="outline" className={roleMeta.badgeClass}>
                      {roleMeta.label}
                    </Badge>
                    {isSelf && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {es ? "Tú" : "You"}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {u.email} ·{" "}
                    {formatTimestamp(u.createdAt, { language, timezone, includeTime: false })}
                  </p>
                </div>

                <Select
                  value={u.role}
                  disabled={isSelf || updatingId === u.id}
                  onValueChange={(val) => void handleRoleChange(u.id, val as UserRole)}
                >
                  <SelectTrigger className="w-full sm:w-[190px]" aria-label={`Role for ${u.email}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {USER_ROLES.map((roleOption) => (
                      <SelectItem key={roleOption} value={roleOption}>
                        {getLocalizedRoleMeta(roleOption, language).label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
