import { Box } from 'ink';
import { useContext, useLayoutEffect } from 'react';

import { CreateDroidFlow } from '@/components/droids/CreateDroidFlow';
import { DeleteDroidFlow } from '@/components/droids/DeleteDroidFlow';
import { DroidsMenu } from '@/components/droids/DroidsMenu';
import { EditDroidFlow } from '@/components/droids/EditDroidFlow';
import { ImportClaudeCodeFlow } from '@/components/droids/ImportClaudeCodeFlow';
import { DroidsFlow } from '@/hooks/enums';
import type { UseDroidsMenu } from '@/hooks/types';
import { PaneContentReportContext } from '@/panes/PaneContentReportContext';

type Props = {
  width: number;
  controller: UseDroidsMenu;
  paneHeight?: number;
};

export function DroidsOverlay({ width, controller, paneHeight }: Props) {
  const {
    flow,
    setFlow,
    selected,
    setSelected,
    close,
    droids,
    droidsLoading,
    droidsError,
    reloadDroids,
    detailDroid,
    setDetailDroid,
    showDetail,
    setShowDetail,
  } = controller;

  // The create/edit/delete/import flows report their measured height so the
  // pane grows to fit them. The menu windows itself to the droid-count sizing,
  // so a flow's last report is withdrawn once the menu is back.
  const reportContentRows = useContext(PaneContentReportContext);
  useLayoutEffect(() => {
    if (flow === DroidsFlow.Menu) {
      reportContentRows?.(undefined);
    }
  }, [flow, reportContentRows]);

  return (
    // flex-start keeps a flow at its natural height for measuring; the row's
    // default stretch would pin it to the current pane height.
    <Box
      width={width}
      alignItems={flow === DroidsFlow.Menu ? undefined : 'flex-start'}
    >
      {flow === DroidsFlow.Menu && (
        <DroidsMenu
          paneHeight={paneHeight}
          droids={droids ?? []}
          loading={droidsLoading}
          error={droidsError}
          onReload={reloadDroids}
          selectedDroid={detailDroid}
          setSelectedDroid={setDetailDroid}
          showDroidDetails={showDetail}
          setShowDroidDetails={setShowDetail}
          onClose={() => {
            close();
          }}
          onCreateDroid={() => {
            setFlow(DroidsFlow.Create);
          }}
          onEditDroid={(droid) => {
            setSelected(droid);
            setFlow(DroidsFlow.Edit);
          }}
          onDeleteDroid={(droid) => {
            setSelected(droid);
            setFlow(DroidsFlow.Delete);
          }}
          onImportDroids={() => {
            setFlow(DroidsFlow.Import);
          }}
        />
      )}
      {flow === DroidsFlow.Create && (
        <CreateDroidFlow
          onComplete={() => {
            setFlow(DroidsFlow.Menu);
          }}
          onCancel={() => {
            setFlow(DroidsFlow.Menu);
          }}
        />
      )}
      {flow === DroidsFlow.Edit && (
        <EditDroidFlow
          droid={selected ?? undefined}
          onComplete={() => {
            setFlow(DroidsFlow.Menu);
            setSelected(null);
          }}
          onCancel={() => {
            setFlow(DroidsFlow.Menu);
            setSelected(null);
          }}
        />
      )}
      {flow === DroidsFlow.Delete && (
        <DeleteDroidFlow
          droid={selected ?? undefined}
          onComplete={() => {
            setFlow(DroidsFlow.Menu);
            setSelected(null);
          }}
          onCancel={() => {
            setFlow(DroidsFlow.Menu);
            setSelected(null);
          }}
        />
      )}
      {flow === DroidsFlow.Import && (
        <ImportClaudeCodeFlow
          onComplete={() => {
            setFlow(DroidsFlow.Menu);
          }}
          onCancel={() => {
            setFlow(DroidsFlow.Menu);
          }}
        />
      )}
    </Box>
  );
}
