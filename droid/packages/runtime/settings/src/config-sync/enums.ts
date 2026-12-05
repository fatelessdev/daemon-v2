/** Local recovery choices; multiple causes can share a wire reason. */
export enum ConfigImportBlockCause {
  OccupiedFile = 'occupied-file',
  FolderLayout = 'folder-layout',
  SameItemBinding = 'same-item-binding',
  OtherOwner = 'other-owner',
  MarkerRejected = 'marker-rejected',
}

/** Stable local conflict reasons for the explicit sync and resolution surfaces. */
export enum ConfigConflictReason {
  Text = 'text',
  Binary = 'binary',
  Metadata = 'metadata',
  DeleteEdit = 'delete-edit',
  AddAdd = 'add-add',
  Rename = 'rename',
  MergeLimit = 'merge-limit',
  InvalidItem = 'invalid-item',
  BaseExpired = 'base-expired',
  RemoteDeleted = 'remote-deleted',
  ItemExists = 'item-exists',
}

/** Admission for local activation versus explicit publication and its review. */
export enum ConfigAccessIntent {
  Pull = 'pull',
  Publish = 'publish',
}

/** Publication reviews the head; resolution reviews the followed selection under Pull consent. */
export enum ConfigPreviewPurpose {
  Publish = 'publish',
  Resolve = 'resolve',
}
