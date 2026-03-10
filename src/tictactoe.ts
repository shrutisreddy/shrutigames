export class TicTacToeRoom {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  // ── helpers: persistent state via DO storage ──────────────────────────────

  private async getBoard(): Promise<(string | null)[]> {
    return (await this.state.storage.get<(string | null)[]>('board')) ?? Array(9).fill(null);
  }

  private async getPlayers(): Promise<{ X?: string; O?: string }> {
    return (await this.state.storage.get<{ X?: string; O?: string }>('players')) ?? {};
  }

  private async getCurrentTurn(): Promise<'X' | 'O'> {
    return (await this.state.storage.get<'X' | 'O'>('currentTurn')) ?? 'X';
  }

  private async getGameOver(): Promise<boolean> {
    return (await this.state.storage.get<boolean>('gameOver')) ?? false;
  }

  private async saveState(
    board: (string | null)[],
    players: { X?: string; O?: string },
    currentTurn: 'X' | 'O',
    gameOver: boolean,
  ): Promise<void> {
    await this.state.storage.put({ board, players, currentTurn, gameOver });
  }

  // ── WebSocket attachment: per-socket session data ─────────────────────────

  private getAttachment(ws: WebSocket): { username: string; symbol: 'X' | 'O' | null } {
    return ws.deserializeAttachment() ?? { username: 'Guest', symbol: null };
  }

  // ── fetch: new connection ─────────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const url = new URL(request.url);
    const username = url.searchParams.get('username') || 'Guest';

    const [board, players, currentTurn, gameOver] = await Promise.all([
      this.getBoard(), this.getPlayers(), this.getCurrentTurn(), this.getGameOver(),
    ]);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);

    // Assign symbol if a slot is free
    let symbol: 'X' | 'O' | null = null;
    if (!players.X) { symbol = 'X'; players.X = username; }
    else if (!players.O) { symbol = 'O'; players.O = username; }

    // Persist session data on the WebSocket itself (survives hibernation)
    server.serializeAttachment({ username, symbol });

    if (symbol) {
      await this.state.storage.put('players', players);
    }

    server.send(JSON.stringify({
      type: 'init', symbol, board, currentTurn, players, gameOver,
    }));

    if (symbol) {
      this.broadcastExcept(server, { type: 'player_joined', players });
    } else {
      server.send(JSON.stringify({ type: 'spectator', board, players }));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  // ── webSocketMessage ──────────────────────────────────────────────────────

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    let data: { type: string; index?: number };
    try { data = JSON.parse(message); } catch { return; }

    const session = this.getAttachment(ws);

    const [board, players, gameOver] = await Promise.all([
      this.getBoard(), this.getPlayers(), this.getGameOver(),
    ]);
    let currentTurn = await this.getCurrentTurn();

    if (data.type === 'move' && typeof data.index === 'number') {
      if (gameOver) return;
      if (!session.symbol || session.symbol !== currentTurn) return;
      if (!players.X || !players.O) {
        ws.send(JSON.stringify({ type: 'error', message: 'Waiting for a second player' }));
        return;
      }
      if (board[data.index] !== null) return;

      board[data.index] = session.symbol;
      const result = this.checkWinner(board);

      if (result) {
        await this.saveState(board, players, currentTurn, true);
        this.broadcastAll({
          type: 'game_over', board,
          winner: result.winner, winLine: result.line,
          winnerName: result.winner === 'X' ? players.X : players.O,
          players,
        });
      } else if (board.every(c => c !== null)) {
        await this.saveState(board, players, currentTurn, true);
        this.broadcastAll({ type: 'draw', board, players });
      } else {
        currentTurn = currentTurn === 'X' ? 'O' : 'X';
        await this.saveState(board, players, currentTurn, false);
        this.broadcastAll({ type: 'update', board, currentTurn });
      }
    }

    if (data.type === 'restart') {
      const freshBoard = Array(9).fill(null);
      await this.saveState(freshBoard, players, 'X', false);
      this.broadcastAll({ type: 'restart', board: freshBoard, currentTurn: 'X' });
    }
  }

  // ── webSocketClose ────────────────────────────────────────────────────────

  async webSocketClose(ws: WebSocket) {
    const session = this.getAttachment(ws);
    if (session?.symbol) {
      const players = await this.getPlayers();
      delete players[session.symbol];
      await this.state.storage.put('players', players);
      this.broadcastAll({ type: 'player_left', players, username: session.username });
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // ── broadcast helpers ─────────────────────────────────────────────────────

  private broadcastAll(msg: unknown) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(text); } catch {}
    }
  }

  private broadcastExcept(exclude: WebSocket, msg: unknown) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (ws !== exclude) try { ws.send(text); } catch {}
    }
  }

  // ── game logic ────────────────────────────────────────────────────────────

  private checkWinner(board: (string | null)[]): { winner: string; line: number[] } | null {
    const lines = [
      [0,1,2],[3,4,5],[6,7,8],
      [0,3,6],[1,4,7],[2,5,8],
      [0,4,8],[2,4,6],
    ];
    for (const line of lines) {
      const [a,b,c] = line;
      if (board[a] && board[a] === board[b] && board[a] === board[c]) {
        return { winner: board[a] as string, line };
      }
    }
    return null;
  }
}
