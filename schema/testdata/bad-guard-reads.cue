// A chart guard whose reads disagree with its spec: the contract is derived from the spec, so a different one is a conflict.
package spectron

bad: base & {chart: setup: guards: isBig: reads: ["flag"]}
