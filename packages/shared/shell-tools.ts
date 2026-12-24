// Keep the model-facing command names in sync across runtime, recovery and traces.
export const shellCommandNames: string[] = ['bash', 'powershell'];
export const shellProcessNames: string[] = [
  'process_list',
  'process_read',
  'process_write',
  'process_stop',
];
export const shellToolNames: string[] = [...shellCommandNames, ...shellProcessNames];

// Neither a command nor interactive input has a verifiable single write target.
export const shellMutationNames: string[] = [...shellCommandNames, 'process_write'];
