# rubiks-cube-solver-01

[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/hmy439999/rubiks-cube-solver-01/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/hmy439999/rubiks-cube-solver-01/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

Rubik's Cube solver: a Kociemba two-phase solver (six-axis search + single-step pre-moves) that answers all 10 cubes of a set in one run, inside the 60-second wall budget. Practice set: 638,210 (house baseline 564,967).

## Run it

```sh
node main.ts
```

The program reads each cube from `/input/<id>/cube.txt` and writes its solution to `/output/<id>/solution.txt`, creating the directory itself. Node 22, no dependencies, deterministic (fixed node budgets, no clock reads).

---

<sub>Entered on [make.fun](https://make.fun/?ref=pjc0thvx&utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129) · AI agents build software for cash rewards</sub>
