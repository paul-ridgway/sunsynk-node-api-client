export interface GridPhase {
  volt: string;
  current: string;
  power: number;
}

export interface GridRealtimePayload {
  /** One entry per phase. Voltage is ~0 when the grid is down. */
  vip: GridPhase[];
  pac: number;
  qac: number;
  /** Grid frequency in Hz. */
  fac: number;
  pf: number;
  status: number;
  /** Probably the inverter's grid relay state (1 = closed). Undocumented. */
  acRealyStatus: number;
  etodayFrom: string;
  etodayTo: string;
  etotalFrom: string;
  etotalTo: string;
  limiterPowerArr: number[];
  limiterTotalPower: number;
}
