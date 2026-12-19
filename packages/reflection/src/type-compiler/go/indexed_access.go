package main

import (
	"math"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimchecker "github.com/microsoft/typescript-go/shim/checker"
	shimscanner "github.com/microsoft/typescript-go/shim/scanner"
	schemametadata "github.com/samchon/typia/packages/typia/native/core/schemas/metadata"
)

type indexedNodeKey struct {
	kind shimast.Kind
	raw  string
}

// The text encoder sometimes splits a wrapper without passing its child node.
// Only use a unique matching access within the actual annotation being rendered.
// Never search the file or resolve a spelling against its top-level bindings.
func indexedFallbackNode(info *fileInfo, reg *registry, ctx *typeContext, raw string, kind shimast.Kind) *shimast.Node {
	root := ctx.indexedAccessNodes
	if !ctx.resolveIndexedAccess || root == nil || reg == nil || reg.checker == nil {
		return nil
	}
	file := shimast.GetSourceFileOfNode(root)
	if file == nil || file != info.file {
		return nil
	}
	if root.Kind == kind && nodeText(file, root) == raw {
		return root
	}
	if reg.indexedNodesByAnnotation == nil {
		reg.indexedNodesByAnnotation = map[*shimast.Node]map[indexedNodeKey]*shimast.Node{}
	}
	index := reg.indexedNodesByAnnotation[root]
	if index == nil {
		index = indexAnnotationNodes(file, root)
		reg.indexedNodesByAnnotation[root] = index
	}
	return index[indexedNodeKey{kind: kind, raw: raw}]
}

func indexAnnotationNodes(file *shimast.SourceFile, root *shimast.Node) map[indexedNodeKey]*shimast.Node {
	index := map[indexedNodeKey]*shimast.Node{}
	var walk func(*shimast.Node, int)
	walk = func(node *shimast.Node, depth int) {
		if depth >= 80 {
			return
		}
		if node.Kind == shimast.KindIndexedAccessType || node.Kind == shimast.KindTypeReference {
			key := indexedNodeKey{kind: node.Kind, raw: nodeText(file, node)}
			if _, duplicate := index[key]; duplicate {
				index[key] = nil
			} else {
				index[key] = node
			}
		}
		// The text encoder can render nested wrappers, but it never renders the
		// object or key of a different indexed access as a child type.
		if node.Kind == shimast.KindIndexedAccessType {
			return
		}
		node.ForEachChild(func(child *shimast.Node) bool {
			walk(child, depth+1)
			return false
		})
	}
	walk(root, 0)
	return index
}

// Pair the text declaration with its exact AST member for the indexed fallback.
// The text declaration still controls property selection and encoding.
func indexedInterfaceMemberTypes(file *shimast.SourceFile, decl *shimast.Node) map[string]*shimast.Node {
	var types map[string]*shimast.Node
	for _, member := range decl.Members() {
		if member.Kind != shimast.KindPropertySignature || member.Type() == nil {
			continue
		}
		name := memberName(file, member)
		if name == "" {
			continue
		}
		raw := nodeText(file, member.Type())
		if !strings.Contains(raw, "[") || !sourceTypeContainsIndexedAccessSyntax(raw, map[string]bool{}) {
			continue
		}
		if types == nil {
			types = make(map[string]*shimast.Node)
		}
		if _, duplicate := types[name]; duplicate {
			types[name] = nil
		} else {
			types[name] = member.Type()
		}
	}
	return types
}

func indexedTextPropertyFallback(info *fileInfo, reg *registry, prop utilityProperty, expr string, ctx *typeContext) string {
	if prop.indexedAccessNode == nil || !strings.Contains(expr, "{kind: 2, typeName: ") {
		return expr
	}
	// Only compare like-for-like text encodings, even on preferred surfaces.
	// A checker result must not displace a different legacy encoding.
	if ctx == nil {
		ctx = &typeContext{seen: map[string]bool{}}
	}
	previous, enabled := ctx.indexedAccessNodes, ctx.resolveIndexedAccess
	defer func() { ctx.indexedAccessNodes, ctx.resolveIndexedAccess = previous, enabled }()
	ctx.indexedAccessNodes, ctx.resolveIndexedAccess = nil, false
	if typeExprCtx(info, reg, prop.typeText, ctx) != expr {
		return expr
	}
	ctx.indexedAccessNodes, ctx.resolveIndexedAccess = prop.indexedAccessNode, true
	return typeExprCtx(info, reg, prop.typeText, ctx)
}

func indexedPropertyTextExpr(info *fileInfo, reg *registry, owner *fileInfo, raw, property string, ctx *typeContext) string {
	legacy := typeExprFromResolvedText(owner, reg, property, ctx)
	if !strings.Contains(legacy, "{kind: 2, typeName: ") || !sourceTypeContainsIndexedAccessSyntax(property, map[string]bool{}) {
		return legacy
	}
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindIndexedAccessType)
	if node == nil {
		return legacy
	}
	sources := indexedValueSources(reg.checker, node, nil)
	if len(sources) != 1 || sources[0] == nil || shimast.GetSourceFileOfNode(sources[0]) != owner.file || nodeText(owner.file, sources[0]) != property {
		return legacy
	}
	previous := ctx.indexedAccessNodes
	ctx.indexedAccessNodes = sources[0]
	defer func() { ctx.indexedAccessNodes = previous }()
	return typeExprCtx(owner, reg, property, ctx)
}

// A fixed tuple of type parameters has one unambiguous argument node per
// element, even when two arguments have identical spelling.
func indexedTupleAliasExpr(info *fileInfo, reg *registry, owner *fileInfo, alias aliasInfo, raw, expanded, legacy string, ctx *typeContext) (string, bool) {
	if alias.typeNode == nil || alias.typeNode.Kind != shimast.KindTupleType ||
		!strings.HasPrefix(expanded, "[") || !strings.HasSuffix(expanded, "]") || !strings.Contains(legacy, "{kind: 2, typeName: ") {
		return "", false
	}
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindTypeReference)
	if node == nil || indexedAliasBody(reg.checker, node) != alias.typeNode {
		return "", false
	}
	args := node.TypeArguments()
	elements := alias.typeNode.AsTupleTypeNode().Elements.Nodes
	items := splitTop(strings.TrimSpace(expanded[1:len(expanded)-1]), ",")
	if len(items) != len(elements) {
		return "", false
	}
	original := make([]string, len(items))
	rendered := make([]string, len(items))
	for i, element := range elements {
		index := slices.Index(alias.params, nodeText(owner.file, element))
		if index < 0 || index >= len(args) || !sameTypeText(items[i], nodeText(info.file, args[index])) {
			return "", false
		}
		value := typeExprFromResolvedText(owner, reg, items[i], ctx)
		original[i] = "{type: " + value + "}"
		if access := args[index]; access.Kind == shimast.KindIndexedAccessType && isUnresolvedInternalTypeExpr(value, items[i]) {
			if checked, ok := checkerIndexedAccessExpr(reg, access, access); ok {
				value = checked
			}
		}
		rendered[i] = "{type: " + value + "}"
	}
	wrap := func(items []string) string { return "{kind: 15, types: [" + strings.Join(items, ", ") + "]}" }
	if wrap(original) != legacy {
		return "", false
	}
	return wrap(rendered), true
}

func nonNullableIndexedAccessExpr(info *fileInfo, reg *registry, owner *fileInfo, source, raw string, ctx *typeContext) string {
	inner := nonNullableTypeText(source)
	node := indexedFallbackNode(info, reg, ctx, raw, shimast.KindTypeReference)
	if node == nil || len(node.TypeArguments()) != 1 {
		return typeExprCtx(owner, reg, inner, ctx)
	}
	checker := reg.checker
	if !isTypeScriptLibSymbol(checker.GetSymbolAtLocation(node.AsTypeReferenceNode().TypeName)) {
		return typeExprCtx(owner, reg, inner, ctx)
	}
	access := indexedSourceType(checker, node.TypeArguments()[0], func(n *shimast.Node) bool {
		return n.Kind == shimast.KindIndexedAccessType
	})
	if access == nil {
		return typeExprCtx(owner, reg, inner, ctx)
	}

	// Apply NonNullable to the checked access before the fallback can expand
	// the referenced alias and bake null or undefined into the metadata.
	ctx.resolveIndexedAccess = false
	legacy := typeExprCtx(owner, reg, inner, ctx)
	ctx.resolveIndexedAccess = true
	accessRaw, _ := sourceTypeNodeText(info, access)
	if strings.HasPrefix(legacy, "{kind: 2, typeName: "+quote(accessRaw)) {
		if expr, ok := checkerIndexedAccessExpr(reg, node, access); ok {
			return expr
		}
	}
	return legacy
}

// The checker allowlist covers each projection, not the other members of a
// source union. Preserve legacy union conversion when another concrete member
// could accept a value that a projection now coerces or reshapes.
func indexedUnionExpr(types []string) string {
	concrete, hasProjection := 0, false
	for _, expr := range types {
		if expr != "{kind: 4}" && expr != "{kind: 5}" {
			concrete++
			hasProjection = hasProjection || strings.Contains(expr, "openApiLegacyTypeName: ")
		}
	}
	if concrete > 1 && hasProjection {
		for i, expr := range types {
			if strings.Contains(expr, "openApiLegacyTypeName: ") {
				types[i] = restoreUnknownIndexedProjections(expr)
			}
		}
	}
	return "{kind: 12, types: [" + strings.Join(types, ", ") + "]}"
}

func restoreUnknownIndexedProjections(expr string) string {
	masked := maskRecoveredDocs(expr)
	template, err := parseExpressionTemplate(masked)
	if err != nil {
		// Leave malformed expressions to the normal emission diagnostics.
		return expr
	}
	var out strings.Builder
	source := "(" + masked + ");"
	offset := 0
	var visit func(*shimast.Node) bool
	visit = func(node *shimast.Node) bool {
		if node.Kind == shimast.KindObjectLiteralExpression {
			for _, prop := range node.AsObjectLiteralExpression().Properties.Nodes {
				propName := prop.Name()
				if prop.Kind != shimast.KindPropertyAssignment || propName == nil ||
					propName.Kind != shimast.KindIdentifier || propName.Text() != "openApiLegacyTypeName" {
					continue
				}
				name := prop.AsPropertyAssignment().Initializer
				if !shimast.IsStringLiteral(name) {
					continue
				}
				start := shimscanner.SkipTrivia(source, node.Pos()) - 1
				out.WriteString(expr[offset:start])
				out.WriteString("{kind: 2, typeName: " + quote(name.Text()))
				// Preserve alias names or docs appended after the projection.
				offset = prop.End() - 1
				return false
			}
		}
		node.ForEachChild(visit)
		return false
	}
	visit(template.parsed)
	out.WriteString(expr[offset:])
	return out.String()
}

func checkerIndexedAccessExpr(reg *registry, node, access *shimast.Node) (string, bool) {
	if value, cached := reg.indexedAccessByNode[node]; cached {
		return value, value != ""
	}
	value := renderCheckedIndexedAccess(reg, node, access)
	if value != "" {
		file := shimast.GetSourceFileOfNode(access)
		value = strings.TrimSuffix(value, "}") + ", openApiInline: true, openApiLegacyTypeName: " + quote(nodeText(file, access)) + "}"
	}
	if reg.indexedAccessByNode == nil {
		reg.indexedAccessByNode = map[*shimast.Node]string{}
	}
	reg.indexedAccessByNode[node] = value
	return value, value != ""
}

func renderCheckedIndexedAccess(reg *registry, node, access *shimast.Node) string {
	checker := reg.checker
	index := access.AsIndexedAccessTypeNode()
	objectType := checker.GetTypeFromTypeNode(index.ObjectType)
	keyType := checker.GetTypeFromTypeNode(index.IndexType)
	if objectType == nil || keyType == nil || objectType.Flags()&shimchecker.TypeFlagsAny != 0 || keyType.Flags()&shimchecker.TypeFlagsAny != 0 {
		return ""
	}
	typ := checker.GetTypeFromTypeNode(access)
	if typ == nil || indexedErrorType(typ) {
		return ""
	}
	if node != access {
		typ = checker.GetTypeFromTypeNode(node)
		if typ == nil || indexedErrorType(typ) {
			return ""
		}
	}
	if typ.Flags()&shimchecker.TypeFlagsIndexedAccess != 0 {
		// A generic access can stay deferred even when its constraint proves a
		// single literal. Wider constraints do not determine the selected type.
		constraint := checker.GetBaseConstraintOfType(typ)
		if constraint == nil || constraint.Flags()&shimchecker.TypeFlagsLiteral == 0 {
			return ""
		}
		typ = constraint
	}
	if (objectType.IsTypeParameter() || keyType.IsTypeParameter()) && typ.Flags()&shimchecker.TypeFlagsLiteral == 0 {
		return ""
	}
	sources := indexedValueSources(checker, access, nil)
	key, cacheable := indexedKey(typ, sources)
	if cacheable {
		if value, found := reg.indexedAccessResults[key]; found {
			return value
		}
	}
	renderer := indexedTypeRenderer{
		checker: checker,
		reg:     reg,
		seen:    map[*shimchecker.Type]bool{},
		memo:    map[indexedRenderKey]indexedRenderResult{},
	}
	value := renderer.render(typ, sources).expr
	if renderer.failed {
		value = ""
	} else if renderer.needsDate {
		value = strings.TrimSuffix(value, "}") + ", " + indexedDateGuardName + ": " + indexedDatePlaceholderName + "()}"
	}
	if cacheable {
		if reg.indexedAccessResults == nil {
			reg.indexedAccessResults = map[indexedRenderKey]string{}
		}
		reg.indexedAccessResults[key] = value
	}
	return value
}

func indexedErrorType(typ *shimchecker.Type) bool {
	return typ.Flags()&shimchecker.TypeFlagsAny != 0 && typ.AsIntrinsicType().IntrinsicName() == "error"
}

// Source nodes are used only to order checker constituents. All type values,
// including generic substitutions and optionality, come from the checker.
func indexedSourceType(checker *shimchecker.Checker, node *shimast.Node, accept func(*shimast.Node) bool) *shimast.Node {
	seen := map[*shimast.Node]bool{}
	for node != nil && !seen[node] {
		seen[node] = true
		if accept(node) {
			return node
		}
		switch node.Kind {
		case shimast.KindParenthesizedType:
			node = node.AsParenthesizedTypeNode().Type
		case shimast.KindTypeOperator:
			if node.AsTypeOperatorNode().Operator != shimast.KindReadonlyKeyword {
				return nil
			}
			node = node.AsTypeOperatorNode().Type
		case shimast.KindTypeReference:
			node = indexedAliasBody(checker, node)
		default:
			return nil
		}
	}
	return nil
}

func indexedAliasBody(checker *shimchecker.Checker, node *shimast.Node) *shimast.Node {
	symbol := indexedTypeReferenceSymbol(checker, node)
	if decl := indexedPropertyDeclaration(symbol); decl != nil && decl.Kind == shimast.KindTypeAliasDeclaration {
		return decl.Type()
	}
	return nil
}

func indexedTypeReferenceSymbol(checker *shimchecker.Checker, node *shimast.Node) *shimast.Symbol {
	symbol := checker.GetSymbolAtLocation(node.AsTypeReferenceNode().TypeName)
	if symbol != nil && shimast.SymbolFlagsOf(symbol)&shimast.SymbolFlagsAlias != 0 {
		return shimchecker.Checker_getAliasedSymbol(checker, symbol)
	}
	return symbol
}

func indexedValueSources(checker *shimchecker.Checker, node *shimast.Node, path []*shimast.Node) []*shimast.Node {
	if len(path) >= 80 || slices.Contains(path, node) {
		return nil
	}
	index := node.AsIndexedAccessTypeNode()
	objectType := checker.GetTypeFromTypeNode(index.ObjectType)
	keyType := checker.GetTypeFromTypeNode(index.IndexType)
	if objectType == nil || keyType == nil {
		return nil
	}
	if shimchecker.IsTypeUsableAsPropertyName(keyType) {
		prop := checker.GetPropertyOfType(objectType, shimchecker.GetPropertyNameFromType(keyType))
		if decl := indexedPropertyDeclaration(prop); decl != nil && decl.Type() != nil {
			return []*shimast.Node{decl.Type()}
		}
	}
	// A numeric index into an array or tuple has no ordinary property declaration.
	if keyType.Flags()&shimchecker.TypeFlagsNumberLike != 0 {
		isElementSource := func(n *shimast.Node) bool {
			switch n.Kind {
			case shimast.KindArrayType, shimast.KindTupleType, shimast.KindIndexedAccessType:
				return true
			case shimast.KindTypeReference:
				t := checker.GetTypeFromTypeNode(n)
				return t != nil && checker.IsArrayType(t)
			}
			return false
		}
		sources := []*shimast.Node{index.ObjectType}
		if access := indexedSourceType(checker, index.ObjectType, func(n *shimast.Node) bool { return n.Kind == shimast.KindIndexedAccessType }); access != nil {
			sources = indexedValueSources(checker, access, append(path, node))
		}
		for _, source := range sources {
			decl := indexedSourceType(checker, source, isElementSource)
			if decl == nil {
				continue
			}
			switch decl.Kind {
			case shimast.KindArrayType:
				return []*shimast.Node{decl.AsArrayTypeNode().ElementType}
			case shimast.KindTupleType:
				elements := decl.AsTupleTypeNode().Elements.Nodes
				if keyType.IsNumberLiteral() {
					pos, err := strconv.Atoi(typiaLiteralExpr(keyType.AsLiteralType().Value()))
					if err != nil || pos < 0 || pos >= len(elements) {
						return nil
					}
					elements = elements[pos : pos+1]
				}
				return elements
			case shimast.KindTypeReference:
				return decl.TypeArguments()
			}
		}
	}
	if indexInfo := checker.GetIndexInfoOfType(objectType, checker.GetStringType()); indexInfo != nil && indexInfo.Declaration() != nil {
		return []*shimast.Node{indexInfo.Declaration().Type()}
	}
	return nil
}

func indexedPropertyDeclaration(prop *shimast.Symbol) *shimast.Node {
	if prop != nil {
		declarations := shimast.SymbolDeclarationsOf(prop)
		if len(declarations) == 1 {
			return declarations[0]
		}
	}
	return nil
}

type indexedTypeRenderer struct {
	checker   *shimchecker.Checker
	reg       *registry
	seen      map[*shimchecker.Type]bool
	memo      map[indexedRenderKey]indexedRenderResult
	visits    int
	bytes     int
	failed    bool
	needsDate bool
}

const (
	indexedDateExpr       = `{kind: 16, typeName: "Date", classType: () => globalThis.Date, validateDate: true}`
	maxIndexedRenderNodes = 4096
	maxIndexedRenderBytes = 256 * 1024
)

type indexedRenderKey struct {
	typ    *shimchecker.Type
	source *shimast.Node
}

type indexedWireKind uint8

const (
	indexedInvalid indexedWireKind = iota
	indexedNullish
	indexedPrimitive
	indexedStringLiteral
	indexedNumberLiteral
	indexedStringEnum
	indexedNumberEnum
	indexedNativeDate
	indexedArray
)

type indexedWireShape struct {
	expr string
	kind indexedWireKind
}

type indexedRenderResult struct {
	shape indexedWireShape
	nodes int
}

func indexedKey(typ *shimchecker.Type, sources []*shimast.Node) (indexedRenderKey, bool) {
	switch len(sources) {
	case 0:
		return indexedRenderKey{typ: typ}, true
	case 1:
		return indexedRenderKey{typ: typ, source: sources[0]}, true
	default:
		return indexedRenderKey{}, false
	}
}

func (r *indexedTypeRenderer) unsupported() string {
	r.failed = true
	return "{kind: 2}"
}

func (r *indexedTypeRenderer) render(typ *shimchecker.Type, sources []*shimast.Node) indexedWireShape {
	if r.failed || typ == nil || indexedErrorType(typ) || r.visits >= maxIndexedRenderNodes || len(r.seen) >= 80 || r.seen[typ] {
		r.failed = true
		return indexedWireShape{}
	}
	key, cacheable := indexedKey(typ, sources)
	if cacheable {
		if entry, ok := r.memo[key]; ok {
			r.visits += entry.nodes
			r.bytes += len(entry.shape.expr)
			if r.visits > maxIndexedRenderNodes || r.bytes > maxIndexedRenderBytes {
				r.failed = true
			}
			return entry.shape
		}
	}
	before := r.visits
	beforeBytes := r.bytes
	r.visits++
	r.seen[typ] = true
	defer delete(r.seen, typ)
	shape := r.renderType(typ, sources)
	r.bytes = beforeBytes + len(shape.expr)
	if shape.kind == indexedInvalid || r.bytes > maxIndexedRenderBytes {
		r.failed = true
	}
	if cacheable {
		r.memo[key] = indexedRenderResult{shape: shape, nodes: r.visits - before}
	}
	return shape
}

func (r *indexedTypeRenderer) renderType(typ *shimchecker.Type, sources []*shimast.Node) indexedWireShape {
	flags := typ.Flags()
	if flags&shimchecker.TypeFlagsEnumLike != 0 {
		if shape, found := r.enum(typ, sources); found {
			return shape
		}
	}
	switch {
	case flags&shimchecker.TypeFlagsUndefined != 0:
		return indexedWireShape{"{kind: 4}", indexedNullish}
	case flags&shimchecker.TypeFlagsNull != 0:
		return indexedWireShape{"{kind: 5}", indexedNullish}
	case flags&shimchecker.TypeFlagsStringLiteral != 0:
		return indexedWireShape{"{kind: 10, literal: " + typiaLiteralExpr(typ.AsLiteralType().Value()) + "}", indexedStringLiteral}
	case flags&shimchecker.TypeFlagsNumberLiteral != 0:
		if expr, ok := indexedFiniteNumber(typ.AsLiteralType().Value()); ok {
			return indexedWireShape{"{kind: 10, literal: " + expr + "}", indexedNumberLiteral}
		}
	case flags&shimchecker.TypeFlagsString != 0:
		return indexedWireShape{"{kind: 6}", indexedPrimitive}
	case flags&shimchecker.TypeFlagsNumber != 0:
		return indexedWireShape{"{kind: 7}", indexedPrimitive}
	case flags&shimchecker.TypeFlagsBoolean != 0:
		return indexedWireShape{"{kind: 8}", indexedPrimitive}
	case typ.IsUnion():
		return r.union(typ, sources)
	case typ.IsIntersection():
		return r.intersection(typ.Types(), sources)
	case flags&shimchecker.TypeFlagsObject != 0:
		if symbol := typ.Symbol(); symbol != nil && shimast.SymbolNameOf(symbol) == "Date" && r.defaultLibrarySymbol(symbol) {
			r.needsDate = true
			return indexedWireShape{indexedDateExpr, indexedNativeDate}
		}
		if r.checker.IsArrayType(typ) {
			args := shimchecker.Checker_getTypeArguments(r.checker, typ)
			if len(args) == 1 {
				return indexedWireShape{"{kind: 14, type: " + r.render(args[0], r.arrayElementSources(sources)).expr + "}", indexedArray}
			}
		}
	}
	return indexedWireShape{}
}

func (r *indexedTypeRenderer) arrayElementSources(sources []*shimast.Node) []*shimast.Node {
	for _, source := range sources {
		node := indexedSourceType(r.checker, source, func(n *shimast.Node) bool {
			if n.Kind == shimast.KindArrayType {
				return true
			}
			if n.Kind == shimast.KindTypeReference {
				t := r.checker.GetTypeFromTypeNode(n)
				return t != nil && r.checker.IsArrayType(t)
			}
			return false
		})
		if node != nil {
			if node.Kind == shimast.KindArrayType {
				return []*shimast.Node{node.AsArrayTypeNode().ElementType}
			}
			return node.TypeArguments()
		}
	}
	return nil
}

func indexedFiniteNumber(value any) (string, bool) {
	expr := typiaLiteralExpr(value)
	number, err := strconv.ParseFloat(expr, 64)
	return expr, err == nil && !math.IsNaN(number) && !math.IsInf(number, 0)
}

func (r *indexedTypeRenderer) enum(typ *shimchecker.Type, sources []*shimast.Node) (indexedWireShape, bool) {
	symbol := typ.Symbol()
	if symbol != nil && shimast.SymbolFlagsOf(symbol)&shimast.SymbolFlagsEnumMember != 0 {
		// A one-member enum and its member can share the same checker type.
		// Preserve the enum's name when the source actually names the enum.
		if declaration := r.enumSource(typ, sources); declaration != nil {
			symbol = declaration
		}
	}
	if symbol == nil || shimast.SymbolFlagsOf(symbol)&shimast.SymbolFlagsEnum == 0 {
		return indexedWireShape{}, false
	}
	values := []string{}
	var domain indexedWireKind
	for _, decl := range shimast.SymbolDeclarationsOf(symbol) {
		if decl.Kind != shimast.KindEnumDeclaration {
			continue
		}
		for _, member := range decl.Members() {
			value := r.checker.GetConstantValue(member)
			kind := indexedNumberEnum
			expr := typiaLiteralExpr(value)
			if _, stringValue := value.(string); stringValue {
				kind = indexedStringEnum
			} else if _, ok := indexedFiniteNumber(value); !ok {
				return indexedWireShape{}, true
			}
			if domain != indexedInvalid && domain != kind {
				return indexedWireShape{}, true
			}
			domain = kind
			r.bytes += len(expr)
			if r.bytes > maxIndexedRenderBytes || len(values) >= maxIndexedRenderNodes {
				return indexedWireShape{}, true
			}
			values = append(values, expr)
		}
	}
	return indexedWireShape{enumTypeExpr(enumInfo{values: values}, shimast.SymbolNameOf(symbol)), domain}, true
}

func (r *indexedTypeRenderer) enumSource(typ *shimchecker.Type, sources []*shimast.Node) *shimast.Symbol {
	seen := map[*shimast.Node]bool{}
	var find func(*shimast.Node, int) *shimast.Symbol
	find = func(node *shimast.Node, depth int) *shimast.Symbol {
		if node == nil || depth >= 80 || seen[node] {
			return nil
		}
		seen[node] = true
		switch node.Kind {
		case shimast.KindTypeReference:
			symbol := indexedTypeReferenceSymbol(r.checker, node)
			if symbol != nil && shimast.SymbolFlagsOf(symbol)&shimast.SymbolFlagsEnum != 0 && r.checker.GetTypeFromTypeNode(node) == typ {
				return symbol
			}
			return find(indexedAliasBody(r.checker, node), depth+1)
		case shimast.KindParenthesizedType, shimast.KindNamedTupleMember, shimast.KindOptionalType:
			return find(node.Type(), depth+1)
		case shimast.KindUnionType, shimast.KindIntersectionType:
			var declaration *shimast.Symbol
			node.ForEachChild(func(child *shimast.Node) bool {
				declaration = find(child, depth+1)
				return declaration != nil
			})
			return declaration
		}
		return nil
	}
	for _, source := range sources {
		if declaration := find(source, 0); declaration != nil {
			return declaration
		}
	}
	return nil
}

func (r *indexedTypeRenderer) union(typ *shimchecker.Type, sources []*shimast.Node) indexedWireShape {
	parts := r.normalizeUnion(typ.Types())
	if len(sources) > 0 {
		ranks := map[*shimchecker.Type]int{}
		seen := map[*shimast.Node]bool{}
		for _, source := range sources {
			r.sourceRanks(source, ranks, seen, 0)
		}
		rank := func(part *shimchecker.Type) int {
			if index, ok := ranks[part]; ok {
				return index
			}
			if part.IsIntersection() {
				for _, item := range part.Types() {
					if index, ok := ranks[item]; ok {
						return index
					}
				}
			}
			return len(ranks)
		}
		parts = slices.Clone(parts)
		slices.SortStableFunc(parts, func(a, b *shimchecker.Type) int { return rank(a) - rank(b) })
	}
	shared := sharedIndexedIntersections(parts)
	shared = slices.DeleteFunc(shared, func(part *shimchecker.Type) bool {
		return part.Flags()&shimchecker.TypeFlagsObject == 0
	})
	if len(shared) > 0 {
		parts = slices.Clone(parts)
		for i, part := range parts {
			rest := slices.DeleteFunc(slices.Clone(part.Types()), func(member *shimchecker.Type) bool {
				return slices.Contains(shared, member)
			})
			if len(rest) != 1 {
				return indexedWireShape{}
			}
			parts[i] = rest[0]
		}
		parts = r.normalizeUnion(parts)
	}

	var domain indexedWireKind
	members := 0
	items := make([]string, 0, len(parts))
	for _, part := range parts {
		shape := r.render(part, sources)
		if r.failed || shape.kind == indexedInvalid {
			return indexedWireShape{}
		}
		if shape.kind != indexedNullish {
			members++
			if domain != indexedInvalid && (domain != shape.kind ||
				(domain != indexedStringLiteral && domain != indexedNumberLiteral && (domain != indexedStringEnum || members > 2))) {
				return indexedWireShape{}
			}
			domain = shape.kind
		}
		items = append(items, shape.expr)
	}
	result := indexedCompositeExpr(12, items)
	if len(shared) > 0 {
		return r.withMarkers(indexedWireShape{result, domain}, shared)
	}
	if domain == indexedInvalid {
		domain = indexedNullish
	}
	return indexedWireShape{result, domain}
}

func (r *indexedTypeRenderer) intersection(parts []*shimchecker.Type, sources []*shimast.Node) indexedWireShape {
	var base indexedWireShape
	var markers []*shimchecker.Type
	for _, part := range parts {
		if part.Flags()&shimchecker.TypeFlagsObject != 0 {
			if !r.phantomBrand(part) {
				markers = append(markers, part)
			}
			continue
		}
		if base.kind != indexedInvalid {
			return indexedWireShape{}
		}
		base = r.render(part, sources)
	}
	return r.withMarkers(base, markers)
}

func (r *indexedTypeRenderer) withMarkers(base indexedWireShape, markers []*shimchecker.Type) indexedWireShape {
	switch base.kind {
	case indexedPrimitive, indexedStringLiteral, indexedNumberLiteral:
	default:
		return indexedWireShape{}
	}
	items := []string{base.expr}
	for _, part := range markers {
		if r.phantomBrand(part) {
			continue
		}
		marker, ok := r.marker(part)
		if !ok || r.failed {
			return indexedWireShape{}
		}
		items = append(items, marker)
	}
	return indexedWireShape{indexedCompositeExpr(13, items), base.kind}
}

func (r *indexedTypeRenderer) phantomBrand(typ *shimchecker.Type) bool {
	// Only erase a readonly literal __brand on a primitive. Other object
	// members may carry constraints the primitive metadata cannot represent.
	properties := r.checker.GetPropertiesOfType(typ)
	if len(properties) != 1 || shimast.SymbolNameOf(properties[0]) != "__brand" || len(r.checker.GetIndexInfosOfType(typ)) != 0 ||
		r.checker.TypeHasCallOrConstructSignatures(typ) {
		return false
	}
	prop := properties[0]
	decl := indexedPropertyDeclaration(prop)
	if decl == nil || decl.Kind != shimast.KindPropertySignature || decl.ModifierFlags()&shimast.ModifierFlagsReadonly == 0 {
		return false
	}
	value := r.checker.GetTypeOfSymbol(prop)
	return value != nil && value.Flags()&shimchecker.TypeFlagsLiteral != 0
}

// The checker flattens boolean and enums when another constituent such as
// undefined is present. Restore their complete domains for runtime coercion.
func (r *indexedTypeRenderer) normalizeUnion(parts []*shimchecker.Type) []*shimchecker.Type {
	present := map[*shimchecker.Type]bool{}
	for _, part := range parts {
		present[part] = true
	}
	groups := map[*shimchecker.Type]*shimchecker.Type{}
	considered := map[*shimast.Symbol]bool{}
	addGroup := func(group *shimchecker.Type) {
		if group == nil || !group.IsUnion() || len(group.Types()) < 2 {
			return
		}
		for _, member := range group.Types() {
			if !present[member] {
				return
			}
		}
		for _, member := range group.Types() {
			groups[member] = group
		}
	}
	for _, part := range parts {
		if part.Flags()&shimchecker.TypeFlagsBooleanLiteral != 0 {
			addGroup(r.checker.GetBooleanType())
		}
		if member := part.Symbol(); member != nil && shimast.SymbolFlagsOf(member)&shimast.SymbolFlagsEnumMember != 0 {
			parent := shimast.SymbolParentOf(member)
			if parent != nil && !considered[parent] {
				considered[parent] = true
				addGroup(r.checker.GetDeclaredTypeOfSymbol(parent))
			}
		}
	}
	if len(groups) == 0 {
		return parts
	}
	normalized := make([]*shimchecker.Type, 0, len(parts))
	emitted := map[*shimchecker.Type]bool{}
	for _, part := range parts {
		if group := groups[part]; group != nil {
			if emitted[group] {
				continue
			}
			emitted[group] = true
			part = group
		}
		normalized = append(normalized, part)
	}
	return normalized
}

// The checker distributes intersections such as ('a' | 'b') & HasDefault.
// Keep shared constituents outside the union so reflection sees the marker
// on the entire property.
func sharedIndexedIntersections(parts []*shimchecker.Type) []*shimchecker.Type {
	if len(parts) < 2 || !parts[0].IsIntersection() {
		return nil
	}
	shared := slices.Clone(parts[0].Types())
	minParts := len(shared)
	for _, part := range parts[1:] {
		if !part.IsIntersection() {
			return nil
		}
		members := part.Types()
		minParts = min(minParts, len(members))
		shared = slices.DeleteFunc(shared, func(member *shimchecker.Type) bool { return !slices.Contains(members, member) })
		if len(shared) == 0 {
			return nil
		}
	}
	if len(shared) == minParts {
		return nil
	}
	return shared
}

func indexedCompositeExpr(kind int, items []string) string {
	if len(items) == 1 {
		return items[0]
	}
	return "{kind: " + strconv.Itoa(kind) + ", types: [" + strings.Join(items, ", ") + "]}"
}

func (r *indexedTypeRenderer) sourceRanks(node *shimast.Node, ranks map[*shimchecker.Type]int, seen map[*shimast.Node]bool, depth int) {
	if node == nil || seen[node] || depth >= 80 {
		return
	}
	seen[node] = true
	switch node.Kind {
	case shimast.KindUnionType, shimast.KindIntersectionType:
		node.ForEachChild(func(child *shimast.Node) bool {
			r.sourceRanks(child, ranks, seen, depth+1)
			return false
		})
		return
	case shimast.KindParenthesizedType, shimast.KindNamedTupleMember, shimast.KindOptionalType, shimast.KindRestType:
		r.sourceRanks(node.Type(), ranks, seen, depth+1)
		return
	case shimast.KindTypeReference:
		r.sourceRanks(indexedAliasBody(r.checker, node), ranks, seen, depth+1)
	case shimast.KindIndexedAccessType:
		for _, source := range indexedValueSources(r.checker, node, nil) {
			r.sourceRanks(source, ranks, seen, depth+1)
		}
	}
	t := r.checker.GetTypeFromTypeNode(node)
	if t != nil {
		if _, found := ranks[t]; !found {
			ranks[t] = len(ranks)
		}
	}
}

func (r *indexedTypeRenderer) defaultLibrarySymbol(symbol *shimast.Symbol) bool {
	if symbol == nil || r.reg.program == nil || shimast.SymbolFlagsOf(symbol)&(shimast.SymbolFlagsClass|shimast.SymbolFlagsInterface) == 0 {
		return false
	}
	for _, decl := range shimast.SymbolDeclarationsOf(symbol) {
		file := shimast.GetSourceFileOfNode(decl)
		if file != nil && r.reg.program.IsSourceFileDefaultLibrary(shimast.SourceFilePathKey(file)) {
			return true
		}
	}
	return false
}

func (r *indexedTypeRenderer) markerValue(typ *shimchecker.Type) string {
	if typ.Flags()&shimchecker.TypeFlagsBooleanLiteral != 0 {
		return "{kind: 10, literal: " + typiaLiteralExpr(typ.AsLiteralType().Value()) + "}"
	}
	return r.render(typ, nil).expr
}

func (r *indexedTypeRenderer) marker(typ *shimchecker.Type) (string, bool) {
	if alias := typ.Alias(); alias != nil && isIndexedFoundationAlias(alias.Symbol()) {
		name, args := shimast.SymbolNameOf(alias.Symbol()), alias.TypeArguments()
		switch name {
		case "HasDefault":
			return typeAnnotationMarker("HasDefault", "tsf:hasDefault", "{kind: 4}"), true
		case "ApiName", "OnUpdate":
			if len(args) == 1 && args[0].IsStringLiteral() {
				annotation := "openapi:name"
				if name == "OnUpdate" {
					annotation = "tsf:onUpdate"
				}
				return typeAnnotationMarker(name, annotation, r.render(args[0], nil).expr), true
			}
			return r.unsupported(), true
		case "MySQL", "DatabaseField", "TsfDatabaseFieldTag":
			if len(args) == 1 {
				annotation := "database:field"
				if name == "MySQL" {
					annotation = "database:mysql"
				}
				expr, _ := internalDatabaseTagMarkerExpr(annotation, r.databaseOptions(args[0]))
				return expr, true
			}
			return r.unsupported(), true
		case "TypeAnnotation":
			if len(args) == 2 && args[0].IsStringLiteral() {
				annotation := args[0].AsLiteralType().Value()
				if annotation, ok := annotation.(string); ok {
					if annotation == "database:mysql" || annotation == "database:field" {
						expr, _ := internalDatabaseTagMarkerExpr(annotation, r.databaseOptions(args[1]))
						return expr, true
					}
					return typeAnnotationMarker(name, annotation, r.markerValue(args[1])), true
				}
			}
			return r.unsupported(), true
		}
	}
	// Typia tags encode their name and payload as properties of a literal type.
	// Read those literal values directly, without running the Typia renderer.
	properties := r.checker.GetPropertiesOfType(typ)
	if len(properties) != 1 || shimast.SymbolNameOf(properties[0]) != "typia.tag" ||
		len(r.checker.GetIndexInfosOfType(typ)) != 0 || r.checker.TypeHasCallOrConstructSignatures(typ) {
		return "", false
	}
	tag := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, typ, "typia.tag")
	if tag == nil {
		return "", false
	}
	tag = r.checker.GetNonNullableType(tag)
	kind := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "kind")
	if kind == nil || !kind.IsStringLiteral() {
		return r.unsupported(), true
	}
	name, ok := kind.AsLiteralType().Value().(string)
	if !ok {
		return r.unsupported(), true
	}
	value := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "value")
	if name == "database:mysql" || name == "database:field" {
		payload := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "schema")
		if payload == nil {
			payload = value
		}
		expr, _ := internalDatabaseTagMarkerExpr(name, r.databaseOptions(payload))
		return expr, true
	}
	if (strings.HasPrefix(name, "tsf:") && name != "tsf:validator" && name != "tsf:length") || strings.HasPrefix(name, "openapi:") {
		payload := "{kind: 4}"
		if value != nil {
			payload = r.markerValue(value)
		}
		return typeAnnotationMarker("TypeAnnotation", name, payload), true
	}
	if value == nil || value.Flags()&shimchecker.TypeFlagsLiteral == 0 {
		return r.unsupported(), true
	}
	expr := typiaTagMarkerExpr(schemametadata.IMetadataTypeTag{Kind: name, Value: value.AsLiteralType().Value()})
	if expr == "" {
		return r.unsupported(), true
	}
	return expr, true
}

// Database annotations carry plain values, not reflected types. Only encode
// options whose values can be recovered directly from literal property types.
func (r *indexedTypeRenderer) databaseOptions(typ *shimchecker.Type) string {
	if typ == nil || typ.Flags()&shimchecker.TypeFlagsObject == 0 || typ.IsClass() ||
		r.checker.TypeHasCallOrConstructSignatures(typ) || len(r.checker.GetIndexInfosOfType(typ)) != 0 {
		return r.unsupported()
	}
	fields := []string{}
	for _, property := range r.checker.GetPropertiesOfType(typ) {
		name := shimast.SymbolNameOf(property)
		if shimast.SymbolFlagsOf(property)&shimast.SymbolFlagsOptional != 0 || !utf8.ValidString(name) || name == "__proto__" {
			return r.unsupported()
		}
		value := r.checker.GetTypeOfSymbol(property)
		switch {
		case value == nil:
			return r.unsupported()
		case value.Flags()&shimchecker.TypeFlagsNull != 0:
			fields = append(fields, quote(name)+": null")
		case value.Flags()&(shimchecker.TypeFlagsStringLiteral|shimchecker.TypeFlagsNumberLiteral|shimchecker.TypeFlagsBooleanLiteral) != 0:
			literal := value.AsLiteralType().Value()
			if literal == nil {
				return r.unsupported()
			}
			fields = append(fields, quote(name)+": "+typiaLiteralExpr(literal))
		default:
			return r.unsupported()
		}
	}
	return "{" + strings.Join(fields, ", ") + "}"
}

func isIndexedFoundationAlias(symbol *shimast.Symbol) bool {
	decl := indexedPropertyDeclaration(symbol)
	if decl == nil {
		return false
	}
	file := shimast.GetSourceFileOfNode(decl)
	if file == nil {
		return false
	}
	path := filepath.ToSlash(string(file.FileName()))
	return strings.Contains(path, "/node_modules/"+foundationPackageSpec+"/") ||
		strings.Contains(path, "/node_modules/"+reflectionPackageSpec+"/")
}
