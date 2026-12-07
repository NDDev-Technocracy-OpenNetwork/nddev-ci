# Inspect YAML syntax without resolving aliases or loading values as Ruby objects.
require "psych"

paths = IO.popen(%w[git ls-files -z --cached --others --exclude-standard], &:read)
abort "Cannot list repository files" unless $?.success?
failed = false
paths.split("\0").uniq.sort.each do |file|
  next unless file.match?(%r{(?:\A|/)\.github/(?:workflows|actions)/.+\.ya?ml\z|(?:\A|/)action\.ya?ml\z|\Aexamples/.+\.ya?ml\z})
  next unless File.file?(file)

  begin
    Psych.parse_stream(File.read(file), filename: file).each do |node|
      next unless node.respond_to?(:anchor) && node.anchor

      kind = node.is_a?(Psych::Nodes::Alias) ? "alias" : "anchor"
      warn "#{file}:#{node.start_line + 1}:#{node.start_column + 1}: YAML #{kind} is not allowed"
      failed = true
    end
  rescue Psych::SyntaxError => error
    warn error.message
    failed = true
  end
end
exit(failed ? 1 : 0)
