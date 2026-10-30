/** Why a `/settings` row cannot be changed from a droid on another machine. */
export enum RemoteSettingUnavailableReason {
  /** Shapes this computer's terminal, so this computer's `/settings` owns it. */
  ThisComputer = 'this-computer',
  /** Lives in the droid machine's own files, which no daemon request writes. */
  DroidMachine = 'droid-machine',
}
