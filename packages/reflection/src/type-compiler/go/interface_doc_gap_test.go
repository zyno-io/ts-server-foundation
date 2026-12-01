package main

import "testing"

func TestRecoveredInterfaceDocsAllowImportsOfTheSameDeclaration(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"support.ts": "export type Timestamp = Date; export type Counts = Record<string, number>;",
		"dto.ts": "import type { Timestamp, Counts } from './support';\n" +
			"export type ResponseCounts = Counts;\n\n" +
			`/** A row returned by the service. */
export interface RowResponse {
	/** The stable row ID. */
	id: string;
	/** When the row was created. */
	createdAt: Timestamp;
}
`,
		"list.ts": `
import type {
	RowResponse,
	ResponseCounts
} from './dto';
export class ListController {
	async index(): Promise<RowResponse[]> { return []; }
	async detail(): Promise<{ rows: RowResponse[]; counts: ResponseCounts }> {
		return { rows: [], counts: {} };
	}
}
`,
		"create.ts": `
import { type RowResponse } from './dto';
type HttpBody<T> = T;
export class CreateController {
	async create(body: HttpBody<RowResponse>): Promise<RowResponse> { return body; }
}
`,
	})
	for _, class := range []string{"ListController", "CreateController"} {
		for _, method := range reg.classes[class].methods {
			t.Run(class+"/"+method.name, func(t *testing.T) {
				got := reg.interfaceDocs.render(method.returnMetadataText, nil)
				assertContainsAll(t, got, `typeName: "RowResponse"`, `description: "A row returned by the service."`, `description: "The stable row ID."`, `description: "When the row was created."`)
				for _, param := range method.params {
					got := reg.interfaceDocs.render(param.metadataText, nil)
					assertContainsAll(t, got, `description: "The stable row ID."`)
				}
			})
		}
	}
}

func TestRecoveredImportedInterfaceDocsReachInheritedRouteProperties(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"base.ts": longInterfaceComment + `
export interface BaseOrder {
	/** Total in USD. */
	total: number;
}
`,
		"order.ts": `
import type { BaseOrder } from './base';
export interface DetailedOrder extends BaseOrder {
	note?: string;
}
`,
		"api.ts": "export * from './order';",
		"controller.ts": `
import type { DetailedOrder } from './api';
export class OrdersController {
	async get(): Promise<DetailedOrder> { return { total: 0 }; }
}
`,
	})
	method := reg.classes["OrdersController"].methods[0]
	got := reg.interfaceDocs.render(method.returnMetadataText, nil)
	assertContainsAll(t, got, `typeName: "DetailedOrder"`, `name: "total", type: {kind: 7}, optional: false, description: "Total in USD."`)
}

func TestRecoveredInterfaceDocsStillCountDifferentImportedBindings(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"private.ts": longInterfaceComment + `
export interface ContactResponse {
	/** @unlisted */
	id: string;
}
export class Internal { item!: ContactResponse; }
`,
		"public.ts": "interface Contact { id: string }\nexport { Contact as ContactResponse };",
		"consumer.ts": `
import type { ContactResponse } from './public';
export class Public { item!: ContactResponse; }
`,
	})
	for _, name := range []string{"Internal", "Public"} {
		assertNotContains(t, classProperty(t, reg, name, "item"), recoveredDocStart)
	}
}

func TestImportedInterfaceDocsDoNotCrossUnverifiedInheritance(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"internal.ts": longInterfaceComment + `
export interface InternalContact {
	/** @unlisted */
	id: string;
}
`,
		"public.ts": "export interface PublicContact { id: string }",
		"middle.ts": `
import type { PublicContact as Contact } from './public';
// import type { InternalContact as Contact } from './internal';
export interface MiddleContact extends Contact {}
`,
		"consumer.ts": `
import type { InternalContact } from './internal';
import type { MiddleContact } from './middle';
interface PublicResponse extends MiddleContact {}
export class Controller {
	standalone!: InternalContact;
	result!: PublicResponse;
}
`,
	})
	assertNotContains(t, classProperty(t, reg, "Controller", "result"), recoveredDocStart)
	got := reg.interfaceDocs.render(classProperty(t, reg, "Controller", "standalone"), nil)
	assertContainsAll(t, got, "unlisted: true")
}

func TestImportedInterfaceDocsAvoidCompetingTypeAliasNames(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"internal.ts": longInterfaceComment + `
export interface InternalContact {
	/** @unlisted */
	id: string;
}
`,
		"internal-route.ts": `
import type { InternalContact } from './internal';
type ContactResponse = InternalContact;
export class InternalController { result!: ContactResponse; }
`,
		"public-route.ts": `
type ContactResponse = { id: string };
export class PublicController { result!: ContactResponse; }
`,
	})
	for _, class := range []string{"InternalController", "PublicController"} {
		got := classProperty(t, reg, class, "result")
		assertContainsAll(t, got, `typeName: "ContactResponse"`)
		assertNotContains(t, got, recoveredDocStart)
	}
}

func TestImportedInterfaceDocsAvoidCompetingExplicitComponentNames(t *testing.T) {
	reg := loadAliasFixture(t, map[string]string{
		"internal.ts": longInterfaceComment + `
export interface InternalContact {
	/** @unlisted */
	id: string;
}
` + longInterfaceComment + `
export interface OtherInternalContact {
	/** @unlisted */
	id: string;
}
`,
		"routes.ts": `
import type { InternalContact, OtherInternalContact } from './internal';
interface PublicContact { id: string }
type ApiName<T extends string> = {};
type ApiType<Name extends string, Body> = Body;
export class Controller {
	implicit!: InternalContact;
	renamed!: OtherInternalContact & ApiName<'PublicContact'>;
	public!: PublicContact & ApiName<'InternalContact'>;
	wrapped!: ApiType<'SharedContact', OtherInternalContact>;
	other!: ApiType<'SharedContact', PublicContact>;
	unique!: ApiType<'UniqueContact', OtherInternalContact>;
}
`,
	})
	for _, field := range []string{"implicit", "renamed", "public", "wrapped", "other"} {
		assertNotContains(t, classProperty(t, reg, "Controller", field), recoveredDocStart)
	}
	got := reg.interfaceDocs.render(classProperty(t, reg, "Controller", "unique"), nil)
	assertContainsAll(t, got, "unlisted: true")
}
