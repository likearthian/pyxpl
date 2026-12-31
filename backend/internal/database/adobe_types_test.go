package database

import (
	"reflect"
	"testing"
)

func TestSparkTypeParserAndStructFlatten(t *testing.T) {
	raw := "struct<id:string,profile:struct<`first name`:string,age:int>,events:array<struct<name:string,ts:timestamp>>,meta:map<string,string>>"
	p := sparkTypeParser{rest: raw, remaining: 1024}
	node, err := p.parse("person")
	if err != nil {
		t.Fatalf("parse failed: %v", err)
	}

	var cols []Column
	flattenSparkStruct(node, "person.", &cols)
	want := []Column{
		{Parent: "person", Name: "person.id", Type: "STRING"},
		{Parent: "person", Name: "person.profile", Type: "STRUCT"},
		{Parent: "person.profile", Name: "person.profile.first name", Type: "STRING"},
		{Parent: "person.profile", Name: "person.profile.age", Type: "INT"},
		{Parent: "person", Name: "person.events", Type: "ARRAY<STRUCT>"},
		{Parent: "person.events", Name: "person.events.name", Type: "STRING"},
		{Parent: "person.events", Name: "person.events.ts", Type: "TIMESTAMP"},
		{Parent: "person", Name: "person.meta", Type: "MAP"},
	}
	if !reflect.DeepEqual(cols, want) {
		t.Fatalf("unexpected flattened columns:\ngot:  %+v\nwant: %+v", cols, want)
	}
}
