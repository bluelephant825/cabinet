"use client";

import { useState } from "react";
import { Plus, FilePlus2, FolderPlus, Archive } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NewFileDialog } from "@/components/sidebar/new-file-dialog";
import { NewFolderDialog } from "@/components/sidebar/new-folder-dialog";
import { NewCabinetDialog } from "@/components/sidebar/new-cabinet-dialog";
import { useAppStore } from "@/stores/app-store";
import { useTreeStore } from "@/stores/tree-store";
import { useLocale } from "@/i18n/use-locale";
import type { TreeNode } from "@/types";

// Directory-like nodes that directly receive newly created files.
const FILE_CONTAINERS = new Set<TreeNode["type"]>(["directory", "cabinet", "app", "website"]);
// Only real folders/cabinets can hold a nested folder.
const FOLDER_CONTAINERS = new Set<TreeNode["type"]>(["directory", "cabinet"]);

function findNode(nodes: TreeNode[], target: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === target) return node;
    if (node.children) {
      const found = findNode(node.children, target);
      if (found) return found;
    }
  }
  return null;
}

function parentOf(p: string): string {
  return p.split("/").slice(0, -1).join("/");
}

export function NewItemMenu({ cabinetParent }: { cabinetParent: string }) {
  const { t } = useLocale();
  const setAppMode = useAppStore((s) => s.setAppMode);
  const { selectedPath, nodes } = useTreeStore();
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [dialog, setDialog] = useState<"folder" | "cabinet" | null>(null);

  const selectedNode = selectedPath ? findNode(nodes, selectedPath) : null;

  // New File lands inside the selected folder/cabinet; beside a selected leaf;
  // otherwise inside the active cabinet (matching context-menu "Create New File").
  const fileParent = selectedNode
    ? FILE_CONTAINERS.has(selectedNode.type)
      ? selectedNode.path
      : parentOf(selectedNode.path)
    : cabinetParent;

  // New Folder lands inside the selected folder/cabinet; beside a selected
  // leaf; otherwise the active cabinet.
  const folderParent = selectedNode
    ? FOLDER_CONTAINERS.has(selectedNode.type)
      ? selectedNode.path
      : parentOf(selectedNode.path)
    : cabinetParent;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          openOnHover
          title={t("sidebar:newMenu")}
          aria-label={t("sidebar:newMenu")}
          className="flex items-center justify-center h-7 w-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top">
          <DropdownMenuItem
            onClick={() => {
              setAppMode("edit");
              setNewFileOpen(true);
            }}
          >
            <FilePlus2 />
            <span>{t("dialogs:newFile.trigger")}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setDialog("folder")}>
            <FolderPlus />
            <span>{t("dialogs:newFolder.trigger")}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setDialog("cabinet")}>
            <Archive />
            <span>{t("dialogs:newCabinet.trigger")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <NewFileDialog
        parentPath={fileParent}
        contextCabinetPath={cabinetParent || null}
        open={newFileOpen}
        onOpenChange={setNewFileOpen}
      />
      <NewFolderDialog
        parentPath={folderParent}
        open={dialog === "folder"}
        onOpenChange={(o) => setDialog(o ? "folder" : null)}
      />
      <NewCabinetDialog
        parentPath={cabinetParent}
        open={dialog === "cabinet"}
        onOpenChange={(o) => setDialog(o ? "cabinet" : null)}
      />
    </>
  );
}
