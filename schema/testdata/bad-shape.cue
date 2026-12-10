// A context field that is not an integer or a boolean would be lowered as an int; it is refused.
package spectron

bad: base & {chart: setup: types: context: fields: note: {type: "string", maxLength: 10}}
