"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { MoreVertical, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";

type RowActionsProps = {
  extraItems?: React.ReactNode;
  editHref?: string;
  onEdit?: () => void;
  deleteTitle: string;
  deleteDescription: React.ReactNode;
  deleteSuccessMessage: string;
  deleteBlockedReason?: string;
  onDelete: () => Promise<{ ok: boolean; error?: string | null }>;
};

export function RowActions({
  extraItems,
  editHref,
  onEdit,
  deleteTitle,
  deleteDescription,
  deleteSuccessMessage,
  deleteBlockedReason,
  onDelete,
}: RowActionsProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, startDelete] = useTransition();

  function handleConfirm() {
    startDelete(async () => {
      const res = await onDelete();
      if (res.ok) {
        toast.success(deleteSuccessMessage);
        setConfirmOpen(false);
      } else {
        toast.error(res.error ?? "Erro ao excluir.");
      }
    });
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11 text-muted-foreground"
          >
            <MoreVertical className="size-4" />
            <span className="sr-only">Mais ações</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {extraItems}
          {editHref ? (
            <DropdownMenuItem asChild>
              <Link href={editHref}>
                <Pencil />
                Editar
              </Link>
            </DropdownMenuItem>
          ) : onEdit ? (
            <DropdownMenuItem onSelect={onEdit}>
              <Pencil />
              Editar
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            onSelect={() => setConfirmOpen(true)}
            className="text-destructive focus:text-destructive"
            disabled={!!deleteBlockedReason}
          >
            <Trash2 />
            {deleteBlockedReason ?? "Excluir"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{deleteTitle}</DialogTitle>
            <DialogDescription>{deleteDescription}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirmOpen(false)}
              disabled={deleting}
            >
              Cancelar
            </Button>
            <Button
              variant="destructive"
              onClick={handleConfirm}
              disabled={deleting}
            >
              {deleting ? "Excluindo…" : "Excluir"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
