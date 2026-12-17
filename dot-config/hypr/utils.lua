local M = {}

function M.parseAlpha(alpha)
	local fraction
	if type(alpha) == "string" then
		local percent = alpha:match("^%s*([%d%.]+)%s*%%%s*$")
		if percent then
			fraction = tonumber(percent) / 100
		else
			alpha = tonumber(alpha)
		end
	end
	if type(alpha) == "number" then
		fraction = alpha > 1 and alpha / 100 or alpha
	end
	if not fraction then
		return nil
	end
	return math.max(0, math.min(1, fraction))
end

function M.withAlpha(color, alpha)
	local hex = color:match("^rgba?%((%x+)%)$")
	if not hex then
		return color
	end

	local fraction = M.parseAlpha(alpha)
	if not fraction then
		return color
	end

	return string.format("rgba(%s%02X)", hex:sub(1, 6), math.floor(fraction * 255 + 0.5))
end

return M
