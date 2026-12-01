package main

import (
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	shimast "github.com/microsoft/typescript-go/shim/ast"
	shimchecker "github.com/microsoft/typescript-go/shim/checker"
	schemametadata "github.com/samchon/typia/packages/typia/native/core/schemas/metadata"
)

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
	var match *shimast.Node
	var walk func(*shimast.Node, int) bool
	walk = func(node *shimast.Node, depth int) bool {
		if depth >= 80 {
			return false
		}
		if node.Kind == kind && nodeText(file, node) == raw {
			if match != nil {
				match = nil
				return true
			}
			match = node
			return false
		}
		// The text encoder can render nested wrappers, but it never renders the
		// object or key of a different indexed access as a child type.
		if node.Kind == shimast.KindIndexedAccessType {
			return false
		}
		return node.ForEachChild(func(child *shimast.Node) bool { return walk(child, depth+1) })
	}
	walk(root, 0)
	return match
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

func checkerIndexedAccessExpr(reg *registry, node, access *shimast.Node) (string, bool) {
	checker := reg.checker
	index := access.AsIndexedAccessTypeNode()
	objectType := checker.GetTypeFromTypeNode(index.ObjectType)
	keyType := checker.GetTypeFromTypeNode(index.IndexType)
	if objectType == nil || keyType == nil || objectType.Flags()&shimchecker.TypeFlagsAny != 0 || keyType.Flags()&shimchecker.TypeFlagsAny != 0 {
		return "", false
	}
	typ := checker.GetTypeFromTypeNode(access)
	if typ == nil || indexedErrorType(typ) {
		return "", false
	}
	if node != access {
		typ = checker.GetTypeFromTypeNode(node)
		if typ == nil || indexedErrorType(typ) {
			return "", false
		}
	}
	if typ.Flags()&shimchecker.TypeFlagsIndexedAccess != 0 {
		// A generic access can stay deferred even when its constraint proves a
		// single literal. Wider constraints do not determine the selected type.
		constraint := checker.GetBaseConstraintOfType(typ)
		if constraint == nil || constraint.Flags()&shimchecker.TypeFlagsLiteral == 0 {
			return "", false
		}
		typ = constraint
	}
	if (objectType.IsTypeParameter() || keyType.IsTypeParameter()) && typ.Flags()&shimchecker.TypeFlagsLiteral == 0 {
		return "", false
	}
	renderer := indexedTypeRenderer{checker: checker, reg: reg, seen: map[*shimchecker.Type]bool{}}
	value := renderer.render(typ, indexedValueSources(checker, access, nil))
	return value, value != "{kind: 2}"
}

func indexedErrorType(typ *shimchecker.Type) bool {
	return typ.Flags()&shimchecker.TypeFlagsAny != 0 && typ.AsIntrinsicType().IntrinsicName() == "error"
}

// Source nodes are used only to order checker constituents. All type values,
// including generic substitutions and optionality, come from the checker.
func indexedSourceType(checker *shimchecker.Checker, node *shimast.Node, accept func(*shimast.Node) bool) *shimast.Node {
	seen := map[*shimast.Node]bool{}
	for node != nil && !seen[node] && len(seen) < 80 {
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
	if symbol != nil && symbol.Flags&shimast.SymbolFlagsAlias != 0 {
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
	if prop != nil && len(prop.Declarations) == 1 {
		return prop.Declarations[0]
	}
	return nil
}

type indexedTypeRenderer struct {
	checker *shimchecker.Checker
	reg     *registry
	seen    map[*shimchecker.Type]bool
	visits  int
}

func (r *indexedTypeRenderer) render(typ *shimchecker.Type, sources []*shimast.Node) string {
	const unknown = "{kind: 2}"
	if typ == nil || indexedErrorType(typ) || r.visits >= 4096 || len(r.seen) >= 80 || r.seen[typ] {
		return unknown
	}
	r.visits++
	r.seen[typ] = true
	defer delete(r.seen, typ)

	flags := typ.Flags()
	switch {
	case flags&shimchecker.TypeFlagsNever != 0:
		return "{kind: 0}"
	case flags&shimchecker.TypeFlagsAny != 0:
		return "{kind: 1}"
	case flags&shimchecker.TypeFlagsVoid != 0:
		return "{kind: 3}"
	case flags&shimchecker.TypeFlagsUndefined != 0:
		return "{kind: 4}"
	case flags&shimchecker.TypeFlagsNull != 0:
		return "{kind: 5}"
	case flags&shimchecker.TypeFlagsEnumLike != 0:
		if expr, ok := r.enum(typ, sources); ok {
			return expr
		}
	}
	switch {
	case flags&shimchecker.TypeFlagsLiteral != 0:
		if value := typ.AsLiteralType().Value(); value != nil {
			return "{kind: 10, literal: " + typiaLiteralExpr(value) + "}"
		}
	case flags&shimchecker.TypeFlagsString != 0:
		return "{kind: 6}"
	case flags&shimchecker.TypeFlagsNumber != 0:
		return "{kind: 7}"
	case flags&shimchecker.TypeFlagsBoolean != 0:
		return "{kind: 8}"
	case flags&shimchecker.TypeFlagsBigInt != 0:
		return "{kind: 9}"
	case flags&shimchecker.TypeFlagsNonPrimitive != 0:
		return "{kind: 17}"
	case flags&shimchecker.TypeFlagsTemplateLiteral != 0 || flags&shimchecker.TypeFlagsStringMapping != 0:
		return "{kind: 23}"
	case typ.IsUnion():
		return r.composite(typ, sources, 12)
	case typ.IsIntersection():
		return r.composite(typ, sources, 13)
	case flags&shimchecker.TypeFlagsObject != 0:
		return r.object(typ)
	}
	return unknown
}

func (r *indexedTypeRenderer) enum(typ *shimchecker.Type, sources []*shimast.Node) (string, bool) {
	symbol := typ.Symbol()
	if symbol != nil && symbol.Flags&shimast.SymbolFlagsEnumMember != 0 {
		// A one-member enum and its member can share the same checker type.
		// Preserve the enum's name when the source actually names the enum.
		for _, source := range sources {
			ref := indexedSourceType(r.checker, source, func(node *shimast.Node) bool {
				if node.Kind != shimast.KindTypeReference {
					return false
				}
				s := indexedTypeReferenceSymbol(r.checker, node)
				return s != nil && s.Flags&shimast.SymbolFlagsEnum != 0 && r.checker.GetTypeFromTypeNode(node) == typ
			})
			if ref != nil {
				symbol = indexedTypeReferenceSymbol(r.checker, ref)
				break
			}
		}
	}
	if symbol == nil || symbol.Flags&shimast.SymbolFlagsEnum == 0 {
		return "", false
	}
	values := []string{}
	for _, decl := range symbol.Declarations {
		if decl.Kind != shimast.KindEnumDeclaration {
			continue
		}
		for _, member := range decl.Members() {
			value := r.checker.GetConstantValue(member)
			if value == nil {
				return "", false
			}
			values = append(values, typiaLiteralExpr(value))
		}
	}
	return enumTypeExpr(enumInfo{values: values}, symbol.Name), len(values) > 0
}

func (r *indexedTypeRenderer) composite(typ *shimchecker.Type, sources []*shimast.Node, kind int) string {
	parts := typ.Types()
	if kind == 12 && len(sources) > 0 {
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
	var shared []*shimchecker.Type
	if kind == 12 {
		shared = sharedIndexedIntersections(parts)
	}
	items := []string{}
	seen := map[string]bool{}
	for _, part := range parts {
		var item string
		if len(shared) == 0 {
			item = r.render(part, sources)
		} else {
			var rest []string
			for _, member := range part.Types() {
				if !slices.Contains(shared, member) {
					rest = append(rest, r.render(member, sources))
				}
			}
			item = indexedCompositeExpr(13, rest)
		}
		if !seen[item] {
			seen[item] = true
			items = append(items, item)
		}
	}
	expr := indexedCompositeExpr(kind, items)
	if len(shared) == 0 {
		return expr
	}
	members := []string{expr}
	for _, member := range shared {
		members = append(members, r.render(member, sources))
	}
	return indexedCompositeExpr(13, members)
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

func (r *indexedTypeRenderer) object(typ *shimchecker.Type) string {
	symbol := typ.Symbol()
	if symbol != nil && isTypeScriptLibSymbol(symbol) {
		switch symbol.Name {
		case "Date":
			if r.reg.program != nil {
				for _, decl := range symbol.Declarations {
					file := shimast.GetSourceFileOfNode(decl)
					if file != nil && r.reg.program.IsSourceFileDefaultLibrary(file.Path()) {
						return indexedDatePlaceholderName + "()"
					}
				}
			}
		case "Promise", "PromiseLike":
			args := shimchecker.Checker_getTypeArguments(r.checker, typ)
			if len(args) == 1 {
				return "{kind: 22, type: " + r.render(args[0], nil) + "}"
			}
		}
	}
	if typ.IsTupleType() {
		args := shimchecker.Checker_getTypeArguments(r.checker, typ)
		items := make([]string, 0, len(args))
		for _, arg := range args {
			items = append(items, "{type: "+r.render(arg, nil)+"}")
		}
		return "{kind: 15, types: [" + strings.Join(items, ", ") + "]}"
	}
	if r.checker.IsArrayType(typ) {
		args := shimchecker.Checker_getTypeArguments(r.checker, typ)
		if len(args) == 1 {
			return "{kind: 14, type: " + r.render(args[0], nil) + "}"
		}
	}
	if marker, ok := r.marker(typ); ok {
		return marker
	}
	if r.checker.TypeHasCallOrConstructSignatures(typ) {
		return "{kind: 2}"
	}

	items := []string{"kind: 18"}
	if symbol != nil && symbol.Flags&(shimast.SymbolFlagsInterface|shimast.SymbolFlagsClass) != 0 && isIdentifierName(symbol.Name) {
		items = append(items, "typeName: "+quote(symbol.Name))
	}
	if index := r.checker.GetIndexInfoOfType(typ, r.checker.GetStringType()); index != nil {
		items = append(items, "index: "+r.render(index.ValueType(), nil))
	}
	props := []string{}
	for _, prop := range r.checker.GetPropertiesOfType(typ) {
		// The checker prefixes internal names for symbol keys and private fields
		// with an invalid UTF-8 byte. They are not JSON property names.
		if prop.Flags&(shimast.SymbolFlagsProperty|shimast.SymbolFlagsAccessor) == 0 || !utf8.ValidString(prop.Name) {
			continue
		}
		propType := r.checker.GetTypeOfSymbol(prop)
		if propType != nil && r.checker.TypeHasCallOrConstructSignatures(propType) {
			continue
		}
		entry := utilityProperty{name: prop.Name, optional: prop.Flags&shimast.SymbolFlagsOptional != 0}
		var sources []*shimast.Node
		if decl := indexedPropertyDeclaration(prop); decl != nil {
			if decl.ModifierFlags()&(shimast.ModifierFlagsPrivate|shimast.ModifierFlagsProtected) != 0 {
				continue
			}
			if file := shimast.GetSourceFileOfNode(decl); file != nil {
				entry.doc = jsDocForNode(file, decl)
			}
			sources = []*shimast.Node{decl.Type()}
		}
		props = append(props, renderPropertySignature(entry, r.render(propType, sources)))
	}
	items = append(items, "types: ["+strings.Join(props, ", ")+"]")
	return "{" + strings.Join(items, ", ") + "}"
}

func (r *indexedTypeRenderer) marker(typ *shimchecker.Type) (string, bool) {
	if alias := typ.Alias(); alias != nil && isIndexedFoundationAlias(alias.Symbol()) {
		switch alias.Symbol().Name {
		case "HasDefault":
			return typeAnnotationMarker("HasDefault", "tsf:hasDefault", "{kind: 4}"), true
		case "TypeAnnotation":
			args := alias.TypeArguments()
			if len(args) == 2 && args[0].IsStringLiteral() {
				name := args[0].AsLiteralType().Value()
				if name, ok := name.(string); ok {
					return typeAnnotationMarker("TypeAnnotation", name, r.render(args[1], nil)), true
				}
			}
		}
	}
	// Typia tags encode their name and payload as properties of a literal type.
	// Read those literal values directly, without running the Typia renderer.
	tag := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, typ, "typia.tag")
	if tag == nil {
		return "", false
	}
	tag = r.checker.GetNonNullableType(tag)
	kind := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "kind")
	if kind == nil || !kind.IsStringLiteral() {
		return "", false
	}
	name, ok := kind.AsLiteralType().Value().(string)
	if !ok {
		return "", false
	}
	var value any
	if v := shimchecker.Checker_getTypeOfPropertyOfType(r.checker, tag, "value"); v != nil && v.Flags()&shimchecker.TypeFlagsLiteral != 0 {
		value = v.AsLiteralType().Value()
	}
	expr := typiaTagMarkerExpr(schemametadata.IMetadataTypeTag{Kind: name, Value: value})
	return expr, expr != ""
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
	path := filepath.ToSlash(file.FileName())
	return strings.Contains(path, "/node_modules/"+foundationPackageSpec+"/") ||
		strings.Contains(path, "/node_modules/"+reflectionPackageSpec+"/")
}
