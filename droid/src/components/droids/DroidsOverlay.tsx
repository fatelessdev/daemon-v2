import { Box } from 'ink';

import { CreateDroidFlow } from '@/components/droids/CreateDroidFlow';
import { DeleteDroidFlow } from '@/components/droids/DeleteDroidFlow';
import { DroidsMenu } from '@/components/droids/DroidsMenu';
import { EditDroidFlow } from '@/components/droids/EditDroidFlow';
import { ImportClaudeCodeFlow } from '@/components/droids/ImportClaudeCodeFlow';
import { DroidsFlow } from '@/hooks/enums';
import type { UseDroidsMenu } from '@/hooks/types';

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

  return (
    <Box width={width}>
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
