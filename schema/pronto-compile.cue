// What pronto's own compiler makes of a flow's chart: `#Reducer` (the release's mecha-reducer.cue) turns the chart, as it stands, into the reducer machine pronto's runtime runs.
// run.sh exports `compiled` beside a flow that has one machine named `order`, to prove pronto accepts the chart the flow carries without the overlay.
package spectron

import pronto "github.com/bonisoft3/pronto"

compiled: (pronto.#Reducer & {machine: flow.machines.order.chart}).out
